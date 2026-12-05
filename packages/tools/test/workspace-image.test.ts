import { crc32 } from 'node:zlib';
import type { ToolContext } from '@saturn-universe/core';
import { expect, it, vi } from 'vitest';
import { inspectToolImage } from '../src/tool-image.js';
import { createWorkspaceImageTool } from '../src/workspace-image.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGPUaDrBwMDAxMDAgKAAGyoBeJOJC8wAAAAASUVORK5CYII=',
  'base64',
);
const webp = Buffer.from(
  'UklGRjwAAABXRUJQVlA4IDAAAADwAQCdASoCAAMAAUAmJaACdLoB+AAEgwAA/ulpH/npmvMH+Tn/0YfxpHjSPhzAAAA=',
  'base64',
);
const webpWithAlpha = Buffer.from(
  'UklGRl4AAABXRUJQVlA4WAoAAAAQAAAAAQAAAgAAQUxQSAcAAAAAZGRkZGRkAFZQOCAwAAAA8AEAnQEqAgADAAFAJiWgAnS6AfgABIMAAP7paR/56ZrzB/k5/9GH8aR40j4cwAAA',
  'base64',
);
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJwBYJP/2Q==',
  'base64',
);

it('identifies images by their content and rejects corrupt or oversized headers', () => {
  expect(inspectToolImage(png)).toEqual({ mediaType: 'image/png', width: 2, height: 3 });
  expect(inspectToolImage(webp)).toEqual({ mediaType: 'image/webp', width: 2, height: 3 });
  expect(inspectToolImage(webpWithAlpha)).toEqual({ mediaType: 'image/webp', width: 2, height: 3 });
  expect(inspectToolImage(jpeg)).toEqual({ mediaType: 'image/jpeg', width: 2, height: 3 });
  expect(inspectToolImage(png.subarray(0, -1))).toBeUndefined();
  const wide = Buffer.from(png);
  wide.writeUInt32BE(4097, 16);
  wide.writeUInt32BE(crc32(wide.subarray(12, 29)), 29);
  expect(inspectToolImage(wide)).toBe('oversized');
});

it('returns an artifact referencing the original image without embedding its bytes in the result', async () => {
  const artifact = {
    artifactId: 'picture',
    sha256: 'b'.repeat(64),
    byteLength: png.length,
    mediaType: 'image/png',
  };
  const put = vi.fn(async () => artifact);
  const readImage = vi.fn(async () => ({ bytes: png, more: false }));
  const binding = createWorkspaceImageTool({
    artifacts: { put },
    resolveResources: async () => ['picture'],
    readImage,
  });
  const signal = new AbortController().signal;
  const context = { resources: ['picture'], signal } as unknown as ToolContext;
  expect(await binding.handler.invoke({ path: 'picture.bin' }, context)).toEqual({
    effect: 'none',
    outcome: {
      status: 'success',
      content: [
        { type: 'text', text: 'picture.bin (2 × 3)' },
        { type: 'image', artifact, alt: 'picture.bin' },
      ],
    },
  });
  expect(readImage).toHaveBeenCalledWith('picture', signal);
  expect(put).toHaveBeenCalledWith(png, 'image/png');
});
