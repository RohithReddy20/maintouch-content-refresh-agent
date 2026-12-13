/**
 * CMS adapter ids, for the type-only files in this folder. Deliberately not re-exported by the barrel: the public
 * name is `CmsAdapterType` from ../workspaces (identical union), and a second export would clash there.
 */
export type CmsAdapterType = "github_pr" | "webhook";

export interface GithubTarget {
  mode: "local" | "remote" | "inherit";
  repo?: string | null;
  baseBranch?: string | null;
  contentDir?: string | null;
}

export interface GithubSettings extends GithubTarget {
  tokenConfigured: boolean;
  effectiveMode: "local" | "remote";
  configurationError?: string | null;
}
