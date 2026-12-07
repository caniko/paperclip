export const MIN_AGENT_JWT_SIGNING_SECRET_LENGTH = 32;

export function parseAgentJwtSigningSecret(value: string | undefined): string | undefined {
  const secret = value?.trim();
  return secret !== undefined && secret.length >= MIN_AGENT_JWT_SIGNING_SECRET_LENGTH ? secret : undefined;
}
