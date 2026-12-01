# Publish to GitHub

This folder is a local draft, not yet a GitHub repository.

1. Decide the project license and confirm permission for every included component. The current Riverbed V2 package is marked private and has no license; World Lite is marked UNLICENSED. The guard and bundled evolution-computer-use dependency declare MIT. Do not publish the entire tree as open source until the owners resolve those rights.
2. Review the GitHub diff and verify no Session IDs, credentials, private chats, DSH home, or house paths are included. The guard here is a genericized public variant requiring a deployment-provided targetSessionId. It is not byte-identical to the installed private deployment.
3. Authenticate the GitHub CLI with gh auth login, then verify gh auth status.
4. From this directory, create the remote only after choosing the account/organization and repository name. The public repository name can be riverbed.
5. After the first push, open the GitHub repository and confirm README rendering, license, component attribution, and that no private state or secrets were included.

The current machine's GitHub CLI token was invalid when this draft was prepared. No remote repository has been created and nothing has been pushed.
