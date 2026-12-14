import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import type { RunId } from '@saturn-universe/core';
import type { ArtifactExchange } from '@saturn-universe/plugin-sdk';
import { saturnHomeDir } from '@saturn-universe/protocol';
import { publishExchange, readExchange } from '@saturn-universe/storage';

function exchangeFailure(error: unknown): never {
  if (error instanceof RuntimeError) throw error;
  throw new RuntimeError(
    'ARTIFACT_UNAVAILABLE',
    'Check Saturn home permissions and available storage, then retry.',
  );
}

const versioned = /^[a-z][a-z0-9.-]{0,95}@[1-9][0-9]{0,5}$/;
export function createArtifactExchange(
  plugin: string,
  requireRun: () => RunId,
  accept: readonly string[],
  home = saturnHomeDir(),
): ArtifactExchange {
  const root = path.join(home, 'exchange', 'v1');
  if (!Array.isArray(accept) || accept.some((v) => typeof v !== 'string' || !versioned.test(v)))
    throw new RuntimeError('ARTIFACT_INCOMPATIBLE', 'Declare versioned artifact types.');
  const types = [...accept];
  return {
    async publish({ consumer, contract, bytes, mediaType }) {
      const originRun = requireRun();
      if (
        typeof consumer !== 'string' ||
        !/^[A-Za-z0-9_.-]{1,128}$/.test(consumer) ||
        typeof contract !== 'string' ||
        !versioned.test(contract) ||
        typeof mediaType !== 'string' ||
        !/^[\w.+-]{1,64}\/[\w.+-]{1,96}$/.test(mediaType)
      )
        throw new RuntimeError(
          'ARTIFACT_INPUT_INVALID',
          'Specify a recipient plugin, versioned contract and media type.',
        );
      return publishExchange(
        root,
        { producer: plugin, originRun, consumer, contract, bytes, mediaType },
        Date.now(),
      ).catch(exchangeFailure);
    },
    async read(id) {
      requireRun();
      const result = await readExchange(root, id, plugin, types, Date.now()).catch(exchangeFailure);
      requireRun();
      return result;
    },
  };
}
