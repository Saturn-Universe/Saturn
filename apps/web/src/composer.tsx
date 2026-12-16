import { useEffect, useRef, useState } from 'react';
import { createStore, useStore } from 'zustand';
import { rpc } from './api.js';
import { SearchSelect } from './controls.js';
import { useLocale } from './locale.js';
import './composer.css';
import {
  FilePreview,
  Raster,
  staticPng,
  base64,
  isRaster,
  imageLimit,
  type Preview,
} from './file-preview.js';

export interface ComposerProps {
  taskModel?: boolean;
  drafts?: ComposerDrafts;
  draftKey: string;
  recipient?: string | undefined;
  sessionId: string;
  workspaceRoot: string;
  active: boolean;
  busy: boolean;
  canSubmit: boolean;
  org: boolean;
  models: readonly { value: string; label: string; disabled?: boolean }[];
  model: string;
  onModelChange: (value: string) => void;
  effort: string;
  onEffortChange: (effort: string) => void;
  efforts?: readonly string[] | undefined;
  suggestion?: { text: string; key: string } | undefined;
  images?: boolean;
  onSubmit: (text: string, effort?: string, images?: { name: string; base64: string }[]) => Promise<boolean>;
  onStop: () => void;
}

type Attachment = Preview & { size: number };
type Item = { id: string; text: string };
type Queue = { revision: string; items: Item[]; applied: boolean };
interface Draft {
  text: string;
  files: Attachment[];

  pending: boolean;
  error: string;
  suggestionKey?: string;
  queue: Queue | null;
  edit: (Item & { original: string }) | null;
}

function newDraft() {
  return createStore<Draft>(() => ({
    text: '',
    files: [],

    pending: false,
    error: '',
    queue: null,
    edit: null,
  }));
}

// Owned by one signed-in workspace shell. Drafts stay in memory across tab changes.
export class ComposerDrafts {
  private readonly entries = new Map<string, ReturnType<typeof newDraft>>();
  move(from: string, to: string) {
    const draft = this.entries.get(from);
    if (!draft || this.entries.has(to)) return;
    this.entries.set(to, draft);
    this.entries.delete(from);
  }
  get(key: string) {
    let draft = this.entries.get(key);
    if (!draft) this.entries.set(key, (draft = newDraft()));
    return draft;
  }
}

const extensions = '.txt,.md,.csv,.json,.log,.xml,.yaml,.yml,.ts,.tsx,.js,.css,.html,.py';
const limit = 64 * 1024;

export function Composer(props: ComposerProps) {
  const [own] = useState(() => new ComposerDrafts());
  const store = (props.drafts ?? own).get(props.draftKey);
  const draft = useStore(store);
  const patch = store.setState;
  const { t } = useLocale();
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const { active, sessionId, workspaceRoot, canSubmit, suggestion, model, org } = props;
  const locked = props.busy || draft.pending || !canSubmit;
  const efforts = org ? [] : (props.efforts ?? []);
  const effort = efforts.includes(props.effort) ? props.effort : '';
  const [over, setOver] = useState(false);
  const [refresh, reload] = useState(0);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!suggestion || store.getState().suggestionKey === suggestion.key) return;
    patch({ suggestionKey: suggestion.key });
    if (!store.getState().text) patch({ text: suggestion.text });
    input.current?.focus();
  }, [suggestion, store, patch]);

  useEffect(() => {
    let ignore = false;
    setUnavailable(false);
    if (!sessionId || !canSubmit || draft.pending) return;
    const previous = store.getState().queue;
    void rpc<Queue>({ type: 'session.queue', sessionId }, { workspaceRoot }).then(
      ({ result }) => {
        if (!ignore && store.getState().queue === previous && !store.getState().pending)
          patch({ queue: result });
      },
      () => {
        if (!ignore) setUnavailable(true);
      },
    );
    return () => {
      ignore = true;
    };
  }, [store, patch, sessionId, workspaceRoot, active, canSubmit, draft.pending, refresh]);

  async function perform(action: () => Promise<void>) {
    if (locked || store.getState().pending) return;
    patch({ pending: true, error: '' });
    try {
      await action();
    } catch (error) {
      patch({ error: error instanceof Error ? error.message : t('Action failed', '操作失败') });
    } finally {
      patch({ pending: false });
    }
  }

  const [preview, show] = useState<Attachment>();
  useEffect(() => show(undefined), [store]);
  const imageProblem = org
    ? t('Organization messages accept text files only.', '组织会话仅支持文本附件。')
    : props.recipient || active
      ? t('Images need a new main-agent message after this run.', '请等运行结束后在主代理会话发送图片。')
      : !props.images
        ? t(
            'Choose a model with image input or attach text instead.',
            '请选择支持图片输入的模型，或改用文本附件。',
          )
        : '';
  const imageFiles = draft.files.filter((f) => f.image);
  const imageWarning = imageFiles.length ? imageProblem : '';
  const canSend = !!(draft.text.trim() || draft.files.length) && !imageWarning;
  function attach(files: File[]) {
    if (!files.length) return;
    void perform(async () => {
      if (files.length + draft.files.length > 5)
        throw Error(t('Up to 5 attachments.', '最多添加 5 个附件。'));
      let textSize = draft.files.filter((f) => !f.image).reduce((n, f) => n + f.size, 0);
      let imageSize = imageFiles.reduce((n, f) => n + f.size, 0);
      const added: Attachment[] = [];
      for (const file of files) {
        if (isRaster(file.type)) {
          if (imageProblem) throw Error(imageProblem);
          const tooLarge = t(
            'Images must fit 4 MiB total after conversion to PNG.',
            '图片转为 PNG 后合计不得超过 4 MiB。',
          );
          if (file.size > imageLimit) throw Error(tooLarge);
          const image = await staticPng(file).catch(() => {
            throw Error(
              t(
                'Use a valid PNG, JPEG or WebP up to 12 MP.',
                '请选择有效的 PNG、JPEG 或 WebP，不超过 1200 万像素。',
              ),
            );
          });
          imageSize += image.size;
          if (imageSize > imageLimit) throw Error(tooLarge);
          added.push({ name: file.name, image, size: image.size });
          continue;
        }
        textSize += file.size;
        if (textSize > limit) throw Error(t('Text files: 64 KiB total.', '文本文件合计不超过 64 KiB。'));
        let text = '';
        if (extensions.split(',').some((ext) => file.name.toLowerCase().endsWith(ext))) {
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
          } catch {
            /* Give one actionable error below. */
          }
        }
        if (!text.trim() || text.includes('\0'))
          throw Error(
            t('Choose a non-empty supported UTF-8 text file', '请选择支持的非空 UTF-8 文本文件') +
              ' · ' +
              file.name,
          );
        added.push({ name: file.name, text, size: file.size });
      }
      patch({ files: [...draft.files, ...added] });
    });
  }

  const queue = draft.queue;
  const items = queue?.items ?? [];
  const staleEdit =
    !!draft.edit && !items.some((item) => item.id === draft.edit?.id && item.text === draft.edit.original);
  async function replace(items: Item[]) {
    if (!queue || !sessionId) return false;
    if (
      items.length > 64 ||
      items.some((i) => !i.text.trim() || i.text.length > 131072 || i.text.trimStart().startsWith('/'))
    )
      throw Error(
        t(
          'Queue accepts up to 64 plain messages, 131072 characters each. No slash commands.',
          '队列最多 64 条普通消息，单条上限 131072 字符，不支持斜杠命令。',
        ),
      );
    const { result } = await rpc<Queue>(
      { type: 'session.queue', sessionId, replace: { revision: queue.revision, items } },
      { workspaceRoot },
    );
    patch({ queue: result });
    if (!result.applied)
      throw Error(
        t('Queue changed elsewhere. Review it before retrying.', '其他窗口更新了队列，请核对后重试。'),
      );
    return true;
  }

  const text = [
    draft.text.trim(),
    ...draft.files.filter((f) => !f.image).map((file) => '[' + file.name + ']\n' + file.text),
  ]
    .filter(Boolean)
    .join('\n\n');
  function send() {
    if (!canSend || (active && (!queue || unavailable))) return;
    void perform(async () => {
      const sent = active
        ? await replace([...items, { id: crypto.randomUUID(), text }])
        : await props.onSubmit(
            text,
            effort || undefined,
            await Promise.all(
              imageFiles.map(async (f) => ({ name: f.name, base64: await base64(f.image!) })),
            ),
          );
      if (sent) patch({ text: '', files: [] });
    });
  }
  function take(item: Item) {
    void perform(async () => {
      if (await replace(items.filter((i) => i.id !== item.id))) {
        patch({ text: item.text });
        if (await props.onSubmit(item.text, effort || undefined)) patch({ text: '' });
      }
    });
  }
  const label = props.recipient
    ? t('Send to ', '发送给 ') + props.recipient
    : active
      ? t('Queue message', '加入队列')
      : t('Send', '发送');
  const attachLabel = !imageProblem
    ? t(
        'Attach up to 5 files · text 64 KiB · images 4 MiB as PNG',
        '最多 5 个附件 · 文本 64 KiB · 图片转 PNG 后 4 MiB',
      )
    : t(
        'Attach text inline · up to 5 files, 64 KiB total',
        '添加文本附件，内容随消息发送 · 最多 5 个，共 64 KiB',
      );
  return (
    <div className="composer-wrap saturn-compose">
      {(unavailable || !!items.length || draft.edit) && (
        <div className="follow-ups">
          <div className="follow-head">
            <strong>
              {unavailable
                ? t('Queue unavailable', '队列不可用')
                : t('Queued', '待发送') + ' · ' + items.length}
            </strong>
            <button type="button" disabled={locked} onClick={() => reload((n) => n + 1)}>
              {t('Refresh', '刷新')}
            </button>
          </div>
          {items.map((item, i) => (
            <div className="follow-item" key={item.id}>
              <span title={item.text}>{item.text}</span>
              {!active && i === 0 && (
                <button
                  type="button"
                  disabled={locked || !!text || !!imageFiles.length || !!draft.edit || unavailable}
                  onClick={() => take(item)}
                >
                  {t('Send next', '发送下一条')}
                </button>
              )}
              <button
                type="button"
                disabled={locked || !!draft.edit || unavailable}
                onClick={() => patch({ edit: { ...item, original: item.text } })}
              >
                {t('Edit', '编辑')}
              </button>
              <button
                type="button"
                disabled={locked || !!draft.edit || unavailable}
                onClick={() =>
                  void perform(async () => {
                    await replace(items.filter((v) => v.id !== item.id));
                  })
                }
              >
                {t('Remove', '移除')}
              </button>
            </div>
          ))}
          {draft.edit && (
            <div>
              <textarea
                aria-label={t('Edit queued message', '编辑待发消息')}
                value={draft.edit.text}
                disabled={locked}
                onChange={(e) => patch({ edit: { ...draft.edit!, text: e.target.value } })}
              />
              {staleEdit && (
                <p role="status">
                  {t(
                    'This message changed or was removed. Copy your draft before cancelling, then review the queue.',
                    '这条消息已被修改或移除。请先复制草稿，再取消编辑并核对队列。',
                  )}
                </p>
              )}
              <button type="button" disabled={locked} onClick={() => patch({ edit: null })}>
                {t('Cancel', '取消')}
              </button>
              <button
                type="button"
                disabled={locked || unavailable || !draft.edit.text.trim() || staleEdit}
                onClick={() =>
                  void perform(async () => {
                    const { id, text } = draft.edit!;
                    if (await replace(items.map((i) => (i.id === id ? { id, text } : i))))
                      patch({ edit: null });
                  })
                }
              >
                {t('Save', '保存')}
              </button>
            </div>
          )}
        </div>
      )}
      <form
        className="composer"
        data-over={over}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setOver(true);
          }
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          setOver(false);
          if (e.dataTransfer.files.length) {
            e.preventDefault();
            attach([...e.dataTransfer.files]);
          }
        }}
      >
        {draft.files.length > 0 && (
          <div className="inline-files">
            {draft.files.map((f, i) => (
              <div key={i} className="file-chip">
                <button type="button" onClick={() => show(f)} aria-label={t('Preview ', '预览 ') + f.name}>
                  {f.image && <Raster image={f.image} thumbnail name={f.name} />}
                  <span>{f.name}</span> {Math.ceil(f.size / 1024)} KiB
                </button>
                <button
                  type="button"
                  aria-label={t('Remove ', '移除 ') + f.name}
                  disabled={draft.pending}
                  onClick={() => patch({ files: draft.files.filter((_, j) => i !== j), error: '' })}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={input}
          aria-label={t('Message', '消息')}
          rows={2}
          value={draft.text}
          placeholder={
            props.recipient
              ? t('Message ', '发送消息给 ') + props.recipient + '…'
              : active
                ? t('Write a follow-up to queue…', '写下下一条待发消息…')
                : !imageProblem
                  ? t('Message Saturn or drop images and text…', '给 Saturn 发消息，或拖入图片和文本…')
                  : t('Message Saturn or drop a text file…', '给 Saturn 发消息，或拖入文本文件…')
          }
          readOnly={draft.pending || !canSubmit}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              attach([...e.clipboardData.files]);
            }
          }}
          onChange={(e) => patch({ text: e.target.value, error: '' })}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              if (!e.repeat) send();
            }
          }}
        />
        <div className="composer-actions">
          <input
            hidden
            multiple
            type="file"
            accept={imageProblem ? extensions : extensions + ',image/png,image/jpeg,image/webp'}
            ref={picker}
            onChange={(e) => {
              attach(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="clip"
            title={attachLabel}
            aria-label={attachLabel}
            disabled={locked}
            onClick={() => picker.current?.click()}
          >
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M20 11 11 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8" />
            </svg>
          </button>
          {!props.recipient && (
            <SearchSelect
              className="compose-model"
              label={org ? t('Provider', '服务商') : t('Model profile', '模型配置')}
              value={model}
              options={props.models}
              onChange={props.onModelChange}
              disabled={locked || props.taskModel || !props.models.length}
            />
          )}
          {!props.recipient && !!efforts.length && (
            <SearchSelect
              className="compose-effort"
              searchable={false}
              label={t('Reasoning effort', '推理强度')}
              value={effort}
              disabled={locked || !!props.taskModel}
              options={['', ...efforts].map((v) => ({
                value: v,
                label: t('Reasoning', '推理') + ' · ' + (v || t('Default', '默认')),
              }))}
              onChange={props.onEffortChange}
            />
          )}
          <div className="compose-send">
            {active && (
              <button type="button" className="stop-run" disabled={locked} onClick={props.onStop}>
                {t('Stop', '停止')}
              </button>
            )}
            <button
              type="submit"
              className="primary"
              aria-label={label}
              title={label}
              disabled={locked || !canSend || (active && (!queue || unavailable))}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={active ? 'M3 6h10M3 12h7M3 18h7M17 10v10M12 15h10' : 'M12 20V4M5 11l7-7 7 7'} />
              </svg>
            </button>
          </div>
        </div>
        {imageWarning && (
          <div role="alert" className="form-error">
            {imageWarning}
          </div>
        )}
        {draft.error && (
          <div className="form-error" role="alert">
            {draft.error}
          </div>
        )}
      </form>
      {preview && draft.files.includes(preview) && (
        <FilePreview file={preview} close={() => show(undefined)} />
      )}
    </div>
  );
}
