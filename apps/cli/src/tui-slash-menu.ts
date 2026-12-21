import type { ChoicePrompt, SlashCommandContext, SlashCommandHint } from './composer.js';

type Action = { kind: 'submit' | 'edit' | 'notice'; text: string } | null;
type Choose = (prompt: ChoicePrompt) => Promise<string | null>;

export const isSubmenu = (text: string) =>
  /^\/(?:skill\s+(?:show|info|toggle|enable|disable|add|remove)|mcp\s+(?:show|get|auth)|hosts\s+stop|effort\s+worker|team\s+--preset)$/i.test(
    text.trim(),
  );

export function hasSlashMenu(text: string) {
  return (
    /^\/(?:team|skill|mcp|config|hosts|permissions)$/i.test(text) ||
    (isSubmenu(text) && !/^\/(?:hosts|effort)\s/i.test(text))
  );
}

export async function slashMenu(
  text: string,
  hint: SlashCommandHint,
  ctx: SlashCommandContext & { runCount: number; activeRun: boolean },
  choose: Choose,
): Promise<Action> {
  const cmd = hint.command;
  let sub = text.toLowerCase().split(/\s+/)[1];
  if (cmd === '/team') {
    const presets = ctx.availableTeamPresets ?? [];
    const options = [
      ...(!sub && (ctx.runCount || ctx.activeRun) ? [{ id: 'view', label: '查看最近团队' }] : []),
      { id: 'new', label: '填写团队任务', meta: '编辑后再发送' },
      ...presets.map((name, i) => ({ id: String(i), label: name, meta: '使用团队预设' })),
    ];
    const picked = options.length === 1 ? 'new' : await choose({ title: '团队', options });
    if (!picked) return null;
    if (picked === 'view') return { kind: 'submit', text: cmd };
    const preset = presets[Number(picked)];
    return { kind: 'edit', text: preset ? '/team --preset ' + preset + ' ' : '/team ' };
  }
  if (cmd === '/permissions') {
    const selected = await choose({
      title: '工作区权限',
      options: [
        { id: 'overview', label: '查看权限与隔离', meta: ctx.permissionMode ?? 'default' },
        { id: 'set', label: '设置本地权限上限 ›' },
        { id: 'revoke', label: '撤销授权 ›' },
        { id: 'audit', label: '查看变更记录' },
      ],
    });
    return selected ? { kind: 'submit', text: selected === 'overview' ? cmd : cmd + ' ' + selected } : null;
  }
  if (!sub) {
    const selected = await choose({
      title: hint.summary,
      options: (hint.argOptions?.([], ctx) ?? []).map((o) => ({
        id: o.value,
        label: o.summary + (o.appendSpace ? ' ›' : ''),
        meta: o.value,
      })),
    });
    if (!selected) return null;
    sub = selected;
  }
  const command = cmd + ' ' + sub;
  if (!isSubmenu(command) || cmd === '/hosts') return { kind: 'submit', text: command };
  const choices = hint.argOptions?.([sub], ctx) ?? [];
  if (!choices.length) {
    return {
      kind: 'notice',
      text:
        cmd === '/skill'
          ? '没有匹配的 Skill，可用 /skill list 查看'
          : '没有匹配的 MCP 服务，可用 /mcp list 查看',
    };
  }
  const readOnly = ['show', 'info', 'get'].includes(sub);
  const target = await choose({
    title: command,
    subtitle: '↑↓ 选择 · Enter 确认 · Esc 取消',
    options: [
      ...(!readOnly ? [{ id: '', label: '取消' }] : []),
      ...choices.map((o) => ({ id: o.value, label: o.value, meta: o.summary })),
    ],
  });
  if (!target) return null;
  const arg = /[\s"'\\]/.test(target) ? '"' + target.replace(/["\\]/g, '\\$&') + '"' : target;
  return { kind: 'submit', text: command + ' ' + arg };
}
