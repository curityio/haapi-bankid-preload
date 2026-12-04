// The Curity Identity Server as the phone sees it. It must equal the server's base URL and be
// served over HTTPS with a certificate the phone trusts.
export const BASE_URL = 'https://idsvr.example.com';

export const CLIENT_ID = 'super-trader';
export const APP_REDIRECT = 'io.curity.example.supertrader:/callback';
export const SCOPES = ['openid'];
