/** Files identifiable as credentials by name, including through a path alias. */
export function isSensitiveAgentReadPath(path: string): boolean {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) =>
      /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.git-credentials|\.netrc|_netrc|\.npmrc|\.pypirc|application_default_credentials\.json|credentials(?:\.[a-z0-9_-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|kdbx))$/i.test(
        segment,
      ),
    );
}
