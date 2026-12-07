import { estimateResponsesInputTokens } from '@saturn-universe/core';
import type { TokenCounter } from '@saturn-universe/core';

export { estimateStringTokens } from '@saturn-universe/core';

export const responsesTokenCounter: TokenCounter = {
  async estimate(input) {
    return { inputTokens: estimateResponsesInputTokens(input), accuracy: 'conservative_estimate' };
  },
};
