// Host startup uses these before the IPC codecs are needed.
export { resolveHostEndpoint, workspaceHashKey } from './endpoint.js';
export { redactExportValue } from './redaction.js';
export { pipeScriptArgs, validateWindowsSid, windowsPowerShell } from './windows-pipe.js';
