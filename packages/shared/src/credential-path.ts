/** File names and directories that hold secrets. Shared by the kernel's approval policy and the desktop file preview. */
const CREDENTIAL_PATH =
  /(^|\/)(\.env(\.[\w.-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_rsa[^/]*|id_ed25519[^/]*|id_ecdsa[^/]*|credentials(\.json)?|[^/]*\.pem|[^/]*\.p12|[^/]*\.key|auth\.json|\.credentials\.json)$|(^|\/)\.(ssh|aws|gnupg|kube|docker)\//i;
const SAFE_ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template|dist)$/i;

export const isSafeEnvTemplate = (p: string): boolean => SAFE_ENV_TEMPLATE.test(p);

export const isCredentialPath = (p: string): boolean => CREDENTIAL_PATH.test(p) && !SAFE_ENV_TEMPLATE.test(p);
