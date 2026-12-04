import { Linking } from 'react-native';
import {
  ActionKind,
  ActionType,
  ClientOperationName,
  PollingStatus,
  StepType,
  createAndroidConfiguration,
  createHaapiConfiguration,
  getRNLogger,
  initializeForHaapi,
  noAuthentication,
  RNLogLevel,
  type BankIdClientOperationActionModel,
  type FormAction,
  type HaapiAccessor,
  type HaapiRepresentation,
  type HaapiResponse,
} from '@curity/identityserver-haapi-react-native-sdk';
import { APP_REDIRECT, CLIENT_ID, SCOPES } from './config';

export type Timings = { negotiationMs: number; toTokenMs: number };
export type PollResult =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'done'; idToken?: string; codeAt: number; redeemMs: number };

const now = () => performance.now();

// The SDK has no call that fetches the HAAPI token on its own; it happens inside start().
// The native SDK logs when the token arrives, and that event marks the end of the negotiation.
// If an SDK version words it differently, the negotiation shows as unknown rather than wrong.
const HAAPI_TOKEN_READY = 'Successfully obtained HAAPI Access Token';
const logger = getRNLogger({ logLevel: RNLogLevel.Info, isSensitiveValueMasked: true });
let haapiTokenAt = 0;
logger.addLogSink((event) => {
  if (event.message.startsWith(HAAPI_TOKEN_READY)) haapiTokenAt = now();
});

function configuration(baseUrl: string, keyStoreAlias: string) {
  return createHaapiConfiguration({
    baseUrl,
    authorizationEndpointUrl: `${baseUrl}/oauth/v2/oauth-authorize`,
    tokenEndpointUrl: `${baseUrl}/oauth/v2/oauth-token`,
    revocationEndpointUrl: `${baseUrl}/oauth/v2/oauth-revoke`,
    authorizationParameters: { scope: SCOPES },
    androidConfig: createAndroidConfiguration({
      clientId: CLIENT_ID,
      appRedirect: APP_REDIRECT,
      keyStoreAlias,
      attestationConfiguration: { useAttestation: true },
      clientAuthenticationMethodConfig: noAuthentication(),
    }),
  });
}

function findBankId(rep: HaapiRepresentation): BankIdClientOperationActionModel | undefined {
  if (rep.stepType === StepType.BankIdClientOperation) return rep.clientOperationActionModel;
  for (const action of rep.actions) {
    if (action.actionType !== ActionType.ClientOperation) continue;
    // SDK 1.2.0 on Android delivers the model as `clientOperationModel`, not the typed `model`.
    const model = action.model ?? (action as unknown as { clientOperationModel?: typeof action.model }).clientOperationModel;
    if (model?.clientOperationType === ClientOperationName.BankId) return model;
  }
  return undefined;
}

function findPoll(rep: HaapiRepresentation): FormAction | undefined {
  if (rep.stepType === StepType.Polling) return rep.mainAction;
  return rep.actions.find(
    (a): a is FormAction => a.actionType === ActionType.Form && a.kind === ActionKind.Poll,
  );
}

function representation(response: HaapiResponse): HaapiRepresentation {
  if (response.responseCategory === 'problem') {
    const p = response.problem;
    throw new Error(p.title?.literal ?? p.messages[0]?.text.literal ?? `HAAPI problem ${p.type}`);
  }
  return response.representation;
}

// One HAAPI accessor and one authorization flow, driven up to a BankID autostart token.
export class Flow {
  private constructor(private readonly accessor: HaapiAccessor) {}

  private step?: HaapiRepresentation;
  private bankId?: BankIdClientOperationActionModel;
  private tokenAt = 0;
  negotiationMs = NaN;
  toTokenMs = 0;

  // Every flow gets its own key alias, so every flow attests from scratch.
  static async create(baseUrl: string): Promise<Flow> {
    const t0 = now();
    const accessor = await initializeForHaapi(configuration(baseUrl, `super-trader-${Date.now()}`), logger);
    const flow = new Flow(accessor);
    try {
      await flow.toAutostartToken(t0);
    } catch (e) {
      flow.close();
      throw e;
    }
    return flow;
  }

  get timings(): Timings {
    return { negotiationMs: this.negotiationMs, toTokenMs: this.toTokenMs };
  }

  // Starts a new authorization flow on this accessor and follows it to a BankID autostart token.
  // start() attests and fetches a HAAPI token every time, so each run has its own negotiation.
  async toAutostartToken(t0 = now()): Promise<void> {
    haapiTokenAt = 0;
    const m = this.accessor.haapiManager;
    let rep = representation(await m.start());
    for (let i = 0; i < 10; i++) {
      const bankId = findBankId(rep);
      if (bankId) {
        this.step = rep;
        this.bankId = bankId;
        this.tokenAt = now();
        const negotiated = haapiTokenAt > t0 ? haapiTokenAt : NaN;
        this.negotiationMs = negotiated - t0;
        this.toTokenMs = this.tokenAt - (Number.isNaN(negotiated) ? t0 : negotiated);
        return;
      }
      rep = representation(await m.submitForm(nextAction(rep), {}));
    }
    throw new Error('No BankID autostart token after 10 steps');
  }

  async launchBankId(): Promise<void> {
    if (!this.bankId) throw new Error('No BankID autostart token');
    const { href, autoStartToken } = this.bankId;
    await Linking.openURL(href || `https://app.bankid.com/?autostarttoken=${autoStartToken}&redirect=null`);
  }

  get tokenAgeMs(): number {
    return now() - this.tokenAt;
  }

  get pollIntervalMs(): number {
    const step = this.step;
    const interval = step?.stepType === StepType.Polling ? Number(step.pollingProperties.interval) : NaN;
    return Number.isFinite(interval) && interval > 0 ? interval : 2000;
  }

  // Polls the BankID order once. 'expired' means the preloaded token is no longer usable.
  async poll(): Promise<PollResult> {
    const action = this.step && findPoll(this.step);
    if (!action) throw new Error('The BankID step has no poll action');
    const m = this.accessor.haapiManager;
    let response = await m.submitForm(action, {});
    if (response.responseCategory === 'problem') return { status: 'expired' };
    let rep = representation(response);
    // BankID finished: the server says "done" and the next request fetches the result. Follow it
    // at once instead of waiting a poll interval.
    if (rep.stepType === StepType.Polling && rep.pollingProperties.status === PollingStatus.Done) {
      response = await m.submitForm(rep.mainAction, {});
      if (response.responseCategory === 'problem') return { status: 'expired' };
      rep = representation(response);
    }
    if (rep.stepType === StepType.OAuthAuthorizationResponse) {
      const code = rep.oauthProperties.code;
      if (!code) throw new Error('The authorization response carried no code');
      const codeAt = now();
      const tokens = await this.accessor.oauthTokenManager.fetchAccessToken(code);
      const redeemMs = now() - codeAt;
      if (tokens.responseType === 'error') throw new Error(tokens.errorDescription ?? tokens.error);
      return { status: 'done', idToken: tokens.idToken, codeAt, redeemMs };
    }
    if (rep.stepType === StepType.Polling && rep.pollingProperties.status === PollingStatus.Failed) {
      return { status: 'expired' };
    }
    if (!findPoll(rep)) return { status: 'expired' };
    this.step = rep;
    const bankId = findBankId(rep);
    if (bankId) this.bankId = bankId;
    return { status: 'pending' };
  }

  close(): void {
    this.accessor.close();
  }
}

// The action that moves the flow towards BankID on this device, without user input.
function nextAction(rep: HaapiRepresentation): FormAction {
  if (rep.stepType === StepType.AuthenticatorSelector) {
    const option = rep.authenticators.find((a) => a.type === 'bankid') ?? rep.authenticators[0];
    if (option) return option.action;
  }
  if (rep.stepType === StepType.Redirection) return rep.redirectAction;
  const forms = rep.actions.filter((a): a is FormAction => a.actionType === ActionType.Form);
  const sameDevice = forms.find((a) => a.kind === ActionKind.BankIdSameDevice);
  if (sameDevice) return sameDevice;
  const poll = findPoll(rep);
  if (poll) return poll;
  if (forms.length === 1) return forms[0];
  throw new Error(`Don't know how to continue from a ${rep.stepType} step`);
}
