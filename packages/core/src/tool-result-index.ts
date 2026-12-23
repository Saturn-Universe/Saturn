// Both the handoff and the searchable directory are metadata only. Never
// serialize arbitrary arguments (especially shell commands) or result bodies.
export function retainedToolReference(id: string, tool: string, value: unknown) {
  if (!/^[\w.:-]{1,200}$/.test(id) || !/^[\w.:-]{1,128}$/.test(tool) || tool === 'read_tool_result') return;
  const ref = { tool_call_id: id, tool };
  if (
    !['read_file', 'write_file', 'edit_file'].includes(tool) ||
    typeof value !== 'string' ||
    value.length > 240
  )
    return ref;
  const path = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    !/^[\p{L}\p{N}._ -]+(?:\/[\p{L}\p{N}._ -]+)*$/u.test(path) ||
    /(?:^|\/)(?:\.{1,2}|\.env(?:\..*)?|\.ssh|\.aws)(?:\/|$)|authorization|api[_-]?key|token|secret|pass(?:word|wd)?|cookie|credential|private[_-]?key|(?:sk-|ghp_|github_pat_|AKIA)[\w-]{8,}|\.pem$|\.key$|[a-z0-9_-]{40,}/i.test(
      path,
    )
  )
    return ref;
  return { ...ref, path };
}
