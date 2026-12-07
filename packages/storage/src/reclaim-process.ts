import { reclaimArchivedPages } from './compact-history.js';

const filename = process.argv[2];
if (!filename) throw new Error('Expected a Saturn database path');
await reclaimArchivedPages(filename);
