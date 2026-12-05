import type { ArtifactStore, ToolBinding, ToolHandler, ToolObservation } from '@saturn-universe/core';
import { inspectToolImage } from './tool-image.js';

export { maxToolImageBytes } from './tool-image.js';

export function createWorkspaceImageTool(options: {
  readonly artifacts: Pick<ArtifactStore, 'put'>;
  readonly resolveResources: NonNullable<ToolHandler['resolveResources']>;
  readonly readImage: (
    resource: string,
    signal: AbortSignal,
  ) => Promise<{ bytes: Uint8Array; more: boolean }>;
}): ToolBinding {
  const failure = (code: string, message: string): ToolObservation => ({
    effect: 'none',
    outcome: { status: 'error', error: { code, message, retryable: false } },
  });
  return {
    definition: {
      name: 'view_image',
      version: '1',
      description: 'View a PNG, JPEG, or WebP file in the workspace. Limit: 4 MiB and 4096 pixels per side.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } },
        required: ['path'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 5000,
    },
    handler: {
      resolveResources: options.resolveResources,
      async invoke(input, context) {
        const { path } = input as { path: string };
        const [resource] =
          context.resources ?? (await options.resolveResources(input, context.workingDirectory, context));
        if (!resource) return failure('WORKSPACE_PATH_INVALID', 'Image must be a file in the workspace.');
        context.signal.throwIfAborted();
        const { bytes, more } = await options.readImage(resource, context.signal);
        context.signal.throwIfAborted();
        const image = more ? 'oversized' : inspectToolImage(bytes);
        if (image === 'oversized')
          return failure('IMAGE_TOO_LARGE', 'Use an image of at most 4 MiB and 4096 pixels per side.');
        if (!image) return failure('IMAGE_INVALID', 'Provide a valid PNG, JPEG, or WebP image.');
        const artifact = await options.artifacts.put(bytes, image.mediaType);
        context.signal.throwIfAborted();
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [
              { type: 'text', text: `${path} (${image.width} × ${image.height})` },
              { type: 'image', artifact, alt: path },
            ],
          },
        };
      },
    },
  };
}
