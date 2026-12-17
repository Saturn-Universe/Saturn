import { useEffect, useRef, useState } from 'react';
import { Dialog } from './controls.js';
import { useLocale } from './locale.js';
import './file-preview.css';

export type Preview = { name: string; text?: string; image?: Blob };
const raster = /^image\/(png|jpeg|webp)$/i;
export const isRaster = (type: string) => raster.test(type);
export const imageLimit = 4 * 1024 * 1024;

async function decode(blob: Blob) {
  if (!isRaster(blob.type) || blob.size > imageLimit) throw Error();
  const bitmap = await createImageBitmap(blob);
  if (bitmap.width > 8192 || bitmap.height > 8192 || bitmap.width * bitmap.height > 12000000) {
    bitmap.close();
    throw Error();
  }
  return bitmap;
}
function draw(canvas: HTMLCanvasElement, bitmap: ImageBitmap, max: number) {
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error();
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
}
// Re-encode locally so metadata and additional frames never enter the request.
export async function staticPng(file: File) {
  const bitmap = await decode(file);
  try {
    const canvas = document.createElement('canvas');
    draw(canvas, bitmap, 8192);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(Error())), 'image/png'),
    );
  } finally {
    bitmap.close();
  }
}
export function base64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function Raster({
  image,
  name,
  thumbnail = false,
}: {
  image: Blob;
  name: string;
  thumbnail?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, fail] = useState(false);
  const { t } = useLocale();
  useEffect(() => {
    let current = true;
    void decode(image)
      .then((bitmap) => {
        try {
          if (current && ref.current) draw(ref.current, bitmap, thumbnail ? 80 : 2560);
        } finally {
          bitmap.close();
        }
      })
      .catch(() => {
        if (current) fail(true);
      });
    return () => {
      current = false;
    };
  }, [image, thumbnail]);
  if (error) return <span>{t('Preview unavailable', '无法预览')}</span>;
  return (
    <canvas role="img" aria-label={name} ref={ref} className={thumbnail ? 'file-thumb' : 'file-image'} />
  );
}
export function FilePreview({ file, close }: { file: Preview; close: () => void }) {
  return (
    <Dialog title={file.name} close={close}>
      {file.image ? (
        <Raster image={file.image} name={file.name} />
      ) : (
        <pre className="resource-preview file-text">{file.text}</pre>
      )}
    </Dialog>
  );
}
