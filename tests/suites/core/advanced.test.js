/**
 * Advanced Decoder Tests
 *
 * Static guardrails for the legacy advanced decoder. Trusted nested decode
 * authority must stay in recursive-decoder.js metadata rules, not ABI/raw-byte
 * heuristics in advanced-decoder.js.
 */

import { readFile } from 'node:fs/promises';

export async function runTests(harness) {
  const results = [];

  const makeResult = (name, passed, result, expected, error, startedAt) =>
    harness.createResult(name, passed, result, expected, error, Date.now() - startedAt);

  {
    const startedAt = Date.now();
    try {
      const source = await readFile(new URL('../../../advanced-decoder.js', import.meta.url), 'utf8');
      const forbidden = [
        'looksLikeMulticall',
        'scanForCalldataPatterns',
        'couldBeFunctionSelector',
        'extractTargetFromEmbedded',
        'extractStandardMulticallBytecodes',
        'extractMulticallWithDeadlineBytecodes',
        'extractMulticallValueBytecodes',
        'extractUniversalRouterBytecodes',
        'extractTargetFromUniversalRouterInput',
        '0x3593564c',
        "parentCall: 'universalRouter'",
        'callType: \'DELEGATECALL\'',
        'item.sender && item.callData',
        'item.to || item[0]',
        'item.data || item[2]'
      ];
      const found = forbidden.filter(term => source.includes(term));
      results.push(makeResult(
        'Advanced decoder has no hardcoded nested-call/protocol heuristics',
        found.length === 0,
        { forbiddenFound: found },
        { forbiddenFound: [] },
        found.length ? `Forbidden heuristic code remains: ${found.join(', ')}` : null,
        startedAt
      ));
    } catch (error) {
      results.push(makeResult(
        'Advanced decoder has no hardcoded nested-call/protocol heuristics',
        false,
        { success: false },
        {},
        error.message,
        startedAt
      ));
    }
  }

  {
    const startedAt = Date.now();
    try {
      const source = await readFile(new URL('../../../recursive-decoder.js', import.meta.url), 'utf8');
      const passed = !source.includes("field.path === 'transactions'")
        && source.includes("if (field.format === 'multicallBatch')")
        && source.includes('getOperationType(opCode, structure = null)');
      results.push(makeResult(
        'Recursive decoder parses batches only when metadata declares multicallBatch and operation labels',
        passed,
        {
          hasTransactionsPathHeuristic: source.includes("field.path === 'transactions'"),
          hasMetadataBatchGate: source.includes("if (field.format === 'multicallBatch')"),
          operationLabelsFromMetadata: source.includes('getOperationType(opCode, structure = null)')
        },
        {},
        passed ? null : 'recursive-decoder.js still has batch/operation hardcoding',
        startedAt
      ));
    } catch (error) {
      results.push(makeResult(
        'Recursive decoder parses batches only when metadata declares multicallBatch and operation labels',
        false,
        { success: false },
        {},
        error.message,
        startedAt
      ));
    }
  }

  {
    const startedAt = Date.now();
    try {
      const source = await readFile(new URL('../../../decode.js', import.meta.url), 'utf8');
      const passed = !source.includes('parseV3Path')
        && source.includes('parseMetadataDeclaredPackedPath')
        && source.includes("['packedPath', 'packedTokenPath', 'uniswapV3Path', 'v3Path'].includes(declaredFormat)");
      results.push(makeResult(
        'Command packed path parsing is gated by explicit command metadata format',
        passed,
        {
          hasOldParserName: source.includes('parseV3Path'),
          hasMetadataParser: source.includes('parseMetadataDeclaredPackedPath')
        },
        {},
        passed ? null : 'decode.js still parses packed token paths without explicit metadata format',
        startedAt
      ));
    } catch (error) {
      results.push(makeResult(
        'Command packed path parsing is gated by explicit command metadata format',
        false,
        { success: false },
        {},
        error.message,
        startedAt
      ));
    }
  }

  return results;
}
