// Modules never bundled into DB Deck's Node code: shared by esbuild.mjs (the extension and its library files) and
// scripts/test.mjs (the tests run the same code the same way).
//
// pg-native is an optional native addon pg only loads if asked; cloudflare:sockets is for Workers only. ssh2 tries
// its optional native crypto (sshcrypto.node) and cpu-features inside try/catch: left out of the bundle, those
// requires fail and ssh2 uses its pure-JavaScript crypto, on every platform (core.md rule 1). The MongoDB driver
// requires its optional add-ons only when their feature is used (Kerberos, AWS / GCP sign-in, snappy / zstd
// compression, client-side encryption, SOCKS): they're native or large and left out, so those features say the
// module is missing. `vscode` is the editor's own API, there at run time in VS Code (and never in tests).
export const MONGODB_OPTIONAL = ['kerberos', 'snappy', '@mongodb-js/zstd', 'mongodb-client-encryption', '@aws-sdk/credential-providers', 'gcp-metadata', 'socks'];
export const NODE_EXTERNALS = ['vscode', 'pg-native', 'cloudflare:sockets', 'cpu-features', '*.node', ...MONGODB_OPTIONAL];
