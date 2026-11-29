/**
 * The MongoDB Node.js driver (with its BSON library), loaded on the first MongoDB connection (`mongodbLib()` in
 * mongodb.ts) from its own file, dist/mongodb.js (esbuild.mjs LIBRARY_BUNDLES). Its optional native add-ons are
 * external and never installed (core.md rule 1). Pinned to 6.22.0: 7.x needs Node 20.19, VS Code 1.90 has 20.9.
 */
import mongodb = require('mongodb');

export { mongodb };
