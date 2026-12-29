export const DYNAMIC_AGENT_CLIENT_ID = "dynamic_agent_client";
export const OPENAI_RESOURCE = "https://api.openai.com/v1";
// Fixed documented SIWC token endpoint. Never supplied by page content.
export const OPENAI_TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
export const REQUIRED_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
export const SIWC_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  REQUIRED_DIRECT_SCOPE,
] as const;
export const OAUTH_RULE_ID = 7001;
// Fixed documented SIWC issuer and JWKS from OpenAI discovery. Never supplied
// by page content or callers.
export const OPENAI_ISSUER = "https://auth.openai.com";
export const OPENAI_JWKS_URI = "https://auth.openai.com/.well-known/jwks.json";
