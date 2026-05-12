/**
 * advanced-decoder.js - Transaction Classifier (advancedTransactionDecoder)
 *
 * Purpose
 *   Top-level router that classifies an inbound RPC request (eth_sendTransaction,
 *   eth_signTypedData_v4, EIP-7702 authorization, etc.) and dispatches to the
 *   right decoder pipeline (ABI vs EIP-712 vs delegation). Loaded into the
 *   page's MAIN world.
 *
 * Trust boundary
 *   The RPC request shape comes from the page (untrusted) by way of the
 *   wallet provider; routing decisions must not be influenced by the page's
 *   identity.
 *
 * Security-critical invariants
 *   - Routing is derived from metadata.context.contract shape and method
 *     name only, never from window.location, document.title, or wallet
 *     identity. A malicious page must not be able to coerce a different
 *     classification.
 *   - Metadata fetching lives in subgraph-metadata.js; this file consumes
 *     window.metadataService and never reaches the network on its own.
 *   - EIP-712 typed-data hashing must remain pure - struct hash computation
 *     does not consult any external state.
 *
 * Trust dependencies
 *   - decode.js (window.SimpleInterface) - ABI decoding for the calldata path.
 *   - eip712-decoder.js - typed-data decoding for the signing path.
 *   - subgraph-metadata.js - fetches metadata; gates verification.
 *   - recursive-decoder.js - nested calldata when display.recursive is set.
 *
 * Out of scope
 *   - Network-level CORS / host whitelisting (background.js).
 *   - On-chain leaf-hash math (onchain-verifier.js).
 */

// Guard against duplicate loading (MAIN world scripts can run multiple times)
if (window.advancedTransactionDecoder) {
  console.log('[KaiSign] Advanced decoder already loaded, skipping');
} else {

console.log('[KaiSign] Loading enhanced advanced transaction decoder...');
const KAISIGN_DEBUG = false;

// Transaction type constants
const TX_TYPES = {
  LEGACY: 0x0,
  ACCESS_LIST: 0x1, 
  EIP1559: 0x2,
  EIP7702: 0x4
};

// Multicall selectors now loaded from registry (see registry-loader.js)
// Uses local-metadata/registry/selectors.json

// EIP-7702 delegation designator prefix
const DELEGATION_DESIGNATOR = '0xef0100';

class AdvancedTransactionDecoder {
  constructor() {
    this.cache = {};
    this.metadataCache = {};
    this.functionSignatureCache = {};
    this.maxDepth = 10; // Prevent infinite recursion
    this.maxBytecodeNesting = 5; // Max levels for bytecode extraction
  }

  /**
   * Main entry point for transaction decoding
   */
  async decodeTransaction(rawTx, contractAddress, chainId) {
    try {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] ===== ADVANCED DECODE START =====`);
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Raw TX type: ${typeof rawTx}`);

      // Parse transaction type and structure
      const txType = this.parseTransactionType(rawTx);
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Transaction type: 0x${txType.toString(16)}`);

      let decodedTx;
      switch (txType) {
        case TX_TYPES.EIP1559:
          decodedTx = await this.decodeType2Transaction(rawTx, contractAddress, chainId);
          break;
        case TX_TYPES.EIP7702:
          decodedTx = await this.decodeType4Transaction(rawTx, contractAddress, chainId);
          break;
        case TX_TYPES.LEGACY:
        case TX_TYPES.ACCESS_LIST:
          // Fallback to existing decoder for legacy types
          decodedTx = await this.decodeLegacyTransaction(rawTx, contractAddress, chainId);
          break;
        default:
          throw new Error(`Unsupported transaction type: 0x${txType.toString(16)}`);
      }

      KAISIGN_DEBUG && console.log(`[AdvDecoder] ===== DECODE COMPLETE =====`);
      return decodedTx;
      
    } catch (error) {
      console.log('[AdvDecoder] Error:', error.message);
      return {
        success: false,
        error: error.message,
        txType: 'unknown',
        intent: 'Failed to decode transaction'
      };
    }
  }

  /**
   * Parse transaction type from raw transaction data
   */
  parseTransactionType(rawTx) {
    // Handle different input formats
    let txData;
    
    if (typeof rawTx === 'object' && rawTx.data) {
      // Standard transaction object
      if (rawTx.type !== undefined) {
        return parseInt(rawTx.type, 16);
      }
      // Try to detect from transaction structure
      if (rawTx.authorizationList) return TX_TYPES.EIP7702;
      if (rawTx.maxFeePerGas || rawTx.maxPriorityFeePerGas) return TX_TYPES.EIP1559;
      if (rawTx.accessList) return TX_TYPES.ACCESS_LIST;
      return TX_TYPES.LEGACY;
    }
    
    if (typeof rawTx === 'string') {
      // Raw transaction bytes
      if (!rawTx.startsWith('0x')) rawTx = '0x' + rawTx;
      if (rawTx.length < 4) return TX_TYPES.LEGACY;
      
      const firstByte = parseInt(rawTx.slice(2, 4), 16);
      if (firstByte >= 0x80) return TX_TYPES.LEGACY; // RLP encoded legacy
      return firstByte; // Typed transaction
    }
    
    return TX_TYPES.LEGACY; // Default fallback
  }

  /**
   * Decode EIP-1559 (Type 2) transactions
   */
  async decodeType2Transaction(rawTx, contractAddress, chainId) {
    KAISIGN_DEBUG && console.log(`[AdvDecoder] Decoding Type 2 (EIP-1559) transaction`);
    
    const txData = this.extractTransactionData(rawTx);
    
    const result = {
      success: true,
      txType: 'EIP-1559',
      chainId: txData.chainId || chainId,
      nonce: txData.nonce,
      maxPriorityFeePerGas: txData.maxPriorityFeePerGas,
      maxFeePerGas: txData.maxFeePerGas,
      gasLimit: txData.gasLimit,
      to: txData.to || contractAddress,
      value: txData.value,
      data: txData.data,
      accessList: txData.accessList || [],
      intent: 'Contract interaction',
      nestedCalls: [],
      allIntents: []
    };

    // Decode the main call
    if (result.data && result.to) {
      const mainCall = await this.decodeCalldata(result.data, result.to, result.chainId);
      result.mainCall = mainCall;
      if (mainCall.success) {
        result.intent = mainCall.intent;
      }

      // Check for multicall pattern and decode nested calls
      const nestedAnalysis = await this.analyzeNestedCalls(result.data, result.to, result.chainId, 0);
      result.nestedCalls = nestedAnalysis.calls;
      result.allIntents = nestedAnalysis.intents;
      result.nestedIntents = nestedAnalysis.intents;

      // Build aggregated intent from nested intents (like recursive-decoder.js pattern)
      if (result.nestedIntents && result.nestedIntents.length > 0) {
        result.aggregatedIntent = result.nestedIntents.join(' + ');
        result.intent = result.aggregatedIntent;
      }
    }

    return result;
  }

  /**
   * Decode EIP-7702 (Type 4) transactions
   */
  async decodeType4Transaction(rawTx, contractAddress, chainId) {
    KAISIGN_DEBUG && console.log(`[AdvDecoder] Decoding Type 4 (EIP-7702) transaction`);
    
    const txData = this.extractTransactionData(rawTx);
    
    const result = {
      success: true,
      txType: 'EIP-7702',
      chainId: txData.chainId || chainId,
      nonce: txData.nonce,
      maxPriorityFeePerGas: txData.maxPriorityFeePerGas,
      maxFeePerGas: txData.maxFeePerGas,
      gasLimit: txData.gasLimit,
      to: txData.to || contractAddress,
      value: txData.value,
      data: txData.data,
      accessList: txData.accessList || [],
      authorizationList: txData.authorizationList || [],
      intent: 'Delegate execution',
      delegations: [],
      nestedCalls: [],
      allIntents: []
    };

    // Parse authorization list
    if (result.authorizationList.length > 0) {
      result.delegations = await this.parseAuthorizationList(result.authorizationList, result.chainId);
    }

    // Decode the main call with delegation context
    if (result.data && result.to) {
      const mainCall = await this.decodeWithDelegation(result.data, result.to, result.delegations, result.chainId);
      result.mainCall = mainCall;
      if (mainCall.success) {
        result.intent = mainCall.intent;
      }

      // Analyze nested calls considering delegations
      const nestedAnalysis = await this.analyzeNestedCallsWithDelegation(
        result.data, result.to, result.delegations, result.chainId, 0
      );
      result.nestedCalls = nestedAnalysis.calls;
      result.allIntents = nestedAnalysis.intents;
      result.nestedIntents = nestedAnalysis.intents;

      // Build aggregated intent from nested intents (like recursive-decoder.js pattern)
      if (result.nestedIntents && result.nestedIntents.length > 0) {
        result.aggregatedIntent = result.nestedIntents.join(' + ');
        result.intent = result.aggregatedIntent;
      }
    }

    return result;
  }

  /**
   * Parse EIP-7702 authorization list
   */
  async parseAuthorizationList(authList, chainId) {
    const delegations = [];
    
    for (const auth of authList) {
      try {
        const delegation = {
          chainId: auth.chainId || auth[0],
          address: auth.address || auth[1],
          nonce: auth.nonce || auth[2],
          yParity: auth.yParity || auth[3],
          r: auth.r || auth[4],
          s: auth.s || auth[5],
          isRevocation: false,
          delegateCode: null,
          delegateMetadata: null
        };

        // Check for revocation (address = 0x0)
        if (delegation.address === '0x0000000000000000000000000000000000000000') {
          delegation.isRevocation = true;
        } else {
          // Get delegate contract code and metadata
          delegation.delegateCode = await this.getDelegateCode(delegation.address, chainId);
          delegation.delegateMetadata = await this.getContractMetadata(delegation.address, chainId);
        }

        delegations.push(delegation);
        KAISIGN_DEBUG && console.log(`[AdvDecoder] Parsed delegation to: ${delegation.address}`);

      } catch (error) {
        KAISIGN_DEBUG && console.log(`[AdvDecoder] Failed to parse authorization:`, error.message);
      }
    }

    return delegations;
  }

  /**
   * Metadata-only nested call analysis.
   *
   * This legacy advanced decoder must not infer wrappers, routers, targets,
   * tuple semantics, or selectors from ABI shape/raw bytes. Recursive decode
   * authority lives in recursive-decoder.js and is driven only by verified
   * ERC-7730 metadata fields such as calldata/target/value paths.
   */
  async analyzeNestedCalls(calldata, contractAddress, chainId, depth = 0) {
    if (depth >= this.maxDepth) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Max nesting depth reached: ${depth}`);
      return { calls: [], intents: [], bytecodes: [], truncated: true };
    }

    const recursiveDecoder = window.recursiveCalldataDecoder;
    if (!recursiveDecoder || typeof recursiveDecoder.decode !== 'function') {
      KAISIGN_DEBUG && console.log('[AdvDecoder] Recursive metadata decoder unavailable; no nested calls inferred');
      return { calls: [], intents: [], bytecodes: [] };
    }

    try {
      const result = await recursiveDecoder.decode(calldata, contractAddress, chainId, null, depth);
      return this.flattenMetadataNestedResult(result);
    } catch (error) {
      KAISIGN_DEBUG && console.log('[AdvDecoder] Metadata nested analysis failed:', error.message);
      return {
        calls: [],
        intents: [],
        bytecodes: [],
        errors: [{ message: error.message }]
      };
    }
  }

  flattenMetadataNestedResult(result) {
    const calls = [];
    const intents = [];
    const bytecodes = [];

    const visit = (node, parentPath = '') => {
      const nested = node?.nestedDecodes || [];
      for (let i = 0; i < nested.length; i++) {
        const item = nested[i];
        const nestedResult = item.result || item.decoded || item;
        const fieldPath = item.fieldPath || `${parentPath}[${i}]`;
        const target = item.targetAddress || nestedResult?.targetAddress || nestedResult?.to;
        const bytecode = nestedResult?.rawData || nestedResult?.calldata || nestedResult?.data;
        const selector = bytecode && bytecode.length >= 10 ? bytecode.slice(0, 10) : nestedResult?.selector;

        calls.push({
          index: calls.length,
          target,
          bytecode,
          selector,
          decoded: nestedResult,
          intent: nestedResult?.aggregatedIntent || nestedResult?.intent || 'Unknown function',
          depth: nestedResult?.depth,
          fieldPath
        });

        if (bytecode) {
          bytecodes.push({
            index: bytecodes.length,
            target,
            bytecode,
            selector,
            fieldPath
          });
        }

        if (nestedResult?.nestedIntents?.length) {
          intents.push(...nestedResult.nestedIntents);
        } else if (nestedResult?.aggregatedIntent || nestedResult?.intent) {
          intents.push(nestedResult.aggregatedIntent || nestedResult.intent);
        }

        visit(nestedResult, fieldPath);
      }
    };

    visit(result);
    return { calls, intents, bytecodes };
  }

  /**
   * Analyze nested calls with EIP-7702 delegation context
   */
  async analyzeNestedCallsWithDelegation(calldata, contractAddress, delegations, chainId, depth) {
    // First do standard nested call analysis
    const standardAnalysis = await this.analyzeNestedCalls(calldata, contractAddress, chainId, depth);
    
    // Then enhance with delegation context
    for (const call of standardAnalysis.calls) {
      // Check if the call target has delegated code
      const delegation = delegations.find(d => d.address.toLowerCase() === call.target.toLowerCase());
      if (delegation && !delegation.isRevocation) {
        // Re-decode with delegation context
        call.delegationContext = delegation;
        call.actualExecutionTarget = delegation.address;
        KAISIGN_DEBUG && console.log(`[AdvDecoder] Call ${call.index} delegates to: ${delegation.address}`);
      }
    }

    return standardAnalysis;
  }

  /**
   * Legacy nested extraction entry point kept for compatibility.
   * No ABI-shape or protocol-specific extraction is performed here.
   */
  async decodeMetadataDefinedNestedCalls(calldata, contractAddress, chainId) {
    const analysis = await this.analyzeNestedCalls(calldata, contractAddress, chainId, 0);
    return analysis.bytecodes || [];
  }

  /**
   * Check if a value looks like calldata (hex string starting with function selector)
   */
  looksLikeCalldata(value) {
    if (typeof value !== 'string') return false;
    if (!value.startsWith('0x')) return false;
    if (value.length < 10) return false; // At least selector

    // Check if first 4 bytes could be a function selector
    const selector = value.slice(0, 10);
    return /^0x[a-fA-F0-9]{8}$/.test(selector);
  }

  /**
   * ABI parameter decoder — delegates to SimpleInterface for correct head/tail decoding
   */
  decodeABIParameters(inputs, paramData) {
    try {
      const SI = window.SimpleInterface;
      if (!SI) throw new Error('SimpleInterface not available');
      const mockAbi = { type: 'function', name: '_decode', inputs };
      const iface = new SI([mockAbi]);
      const decoded = iface.decodeFunctionData('_decode', '0x00000000' + paramData);
      const result = {};
      for (let i = 0; i < inputs.length && i < decoded.length; i++) {
        const name = inputs[i].name || `param${i}`;
        let val = decoded[i];
        if (val && typeof val === 'object' && val._isBigNumber) {
          val = val._value || BigInt(val._hex).toString();
        }
        result[name] = val;
      }
      return result;
    } catch (e) {
      KAISIGN_DEBUG && console.log('[AdvDecoder] decodeABIParameters failed:', e.message);
      return {};
    }
  }

  /**
   * Decode with EIP-7702 delegation context
   */
  async decodeWithDelegation(calldata, contractAddress, delegations, chainId) {
    // Check if the contract has delegated code
    const delegation = delegations.find(d => 
      d.address.toLowerCase() === contractAddress.toLowerCase() && !d.isRevocation
    );

    if (delegation) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Decoding with delegation to: ${delegation.address}`);
      // Decode using the delegate contract's metadata
      return await this.decodeCalldata(calldata, delegation.address, chainId);
    }
    
    // Standard decoding
    return await this.decodeCalldata(calldata, contractAddress, chainId);
  }

  /**
   * Get delegate contract code
   */
  async getDelegateCode(address, chainId) {
    try {
      // This would typically make an RPC call to get contract code
      // For now, return delegation designator format
      return DELEGATION_DESIGNATOR + address.slice(2).toLowerCase();
    } catch (error) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Failed to get delegate code:`, error.message);
      return null;
    }
  }

  /**
   * Extract transaction data from various formats
   */
  extractTransactionData(rawTx) {
    if (typeof rawTx === 'object') {
      // Already parsed transaction object
      return {
        chainId: rawTx.chainId,
        nonce: rawTx.nonce,
        maxPriorityFeePerGas: rawTx.maxPriorityFeePerGas,
        maxFeePerGas: rawTx.maxFeePerGas,
        gasLimit: rawTx.gasLimit || rawTx.gas,
        to: rawTx.to || rawTx.destination,
        value: rawTx.value || rawTx.amount,
        data: rawTx.data || rawTx.payload,
        accessList: rawTx.accessList,
        authorizationList: rawTx.authorizationList
      };
    }
    
    if (typeof rawTx === 'string') {
      // TODO: Implement RLP decoding for raw transaction bytes
      // This would require a full RLP decoder implementation
      throw new Error('Raw transaction bytes decoding not yet implemented');
    }
    
    throw new Error('Invalid transaction format');
  }

  /**
   * Fallback to existing decoder for legacy transactions
   */
  async decodeLegacyTransaction(rawTx, contractAddress, chainId) {
    // Extract data from transaction
    const txData = this.extractTransactionData(rawTx);
    
    if (window.decodeCalldata && txData.data && (txData.to || contractAddress)) {
      return await window.decodeCalldata(txData.data, txData.to || contractAddress, chainId);
    }
    
    return {
      success: false,
      error: 'Legacy transaction decoder not available',
      txType: 'legacy'
    };
  }

  /**
   * Enhanced calldata decoder with field path resolution
   */
  async decodeCalldata(data, contractAddress, chainId) {
    try {
      const selector = this.extractFunctionSelector(data);
      if (!selector) {
        return {
          success: false,
          error: 'Invalid calldata format',
          selector: '0x',
          intent: 'Invalid data'
        };
      }
      
      // Get metadata for enhanced decoding
      const metadata = await this.getContractMetadata(contractAddress, chainId);
      if (!metadata) {
        // Fallback to existing decoder
        if (window.decodeCalldata) {
          return await window.decodeCalldata(data, contractAddress, chainId);
        }
        return {
          success: false,
          error: 'No metadata found',
          selector,
          intent: 'Unknown function'
        };
      }
      
      // Find function signature
      let functionSignature = this.functionSignatureCache[selector];
      let functionName = functionSignature ? functionSignature.split('(')[0] : undefined;
      
      if (!functionSignature && metadata.context?.contract?.abi) {
        for (const item of metadata.context.contract.abi) {
          if (item.type === 'function' && item.selector === selector) {
            const inputs = item.inputs || [];
            const types = inputs.map(input => input.type).join(',');
            functionSignature = `${item.name}(${types})`;
            functionName = item.name;
            this.functionSignatureCache[selector] = functionSignature;
            break;
          }
        }
      }
      
      if (!functionSignature || !functionName) {
        if (window.decodeCalldata) {
          return await window.decodeCalldata(data, contractAddress, chainId);
        }
        return {
          success: false,
          error: 'Function not found in metadata',
          selector,
          intent: 'Unknown function'
        };
      }
      
      // Get field information with path resolution
      const { intent, fieldInfo } = this.extractFieldInformation(
        metadata, functionSignature, functionName
      );
      
      // Decode parameters with enhanced formatting
      const decodedResult = await this.decodeParametersWithFieldPaths(
        data, metadata, functionSignature, functionName, fieldInfo
      );

      // Substitute intent template with actual decoded values
      const substitutedIntent = this.substituteIntentTemplate(
        intent,
        decodedResult.params,
        decodedResult.formatted
      );

      return {
        success: true,
        selector,
        function: functionSignature,
        functionName,
        params: decodedResult.params,
        intent: substitutedIntent || 'Contract interaction',
        formatted: decodedResult.formatted,
        fieldPaths: decodedResult.fieldPaths
      };

    } catch (error) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Enhanced calldata decode error:`, error.message);
      
      // Fallback to existing decoder
      if (window.decodeCalldata) {
        return await window.decodeCalldata(data, contractAddress, chainId);
      }
      
      return {
        success: false,
        error: error.message,
        selector: this.extractFunctionSelector(data) || '0x',
        intent: 'Decode failed'
      };
    }
  }

  /**
   * Extract field information from metadata with support for multiple formats
   */
  extractFieldInformation(metadata, functionSignature, functionName) {
    let intent = 'Contract interaction';
    const fieldInfo = {};
    
    // Try ERC-7730 display.formats first
    if (metadata.display?.formats?.[functionSignature]) {
      const format = metadata.display.formats[functionSignature];
      intent = format.intent || intent;
      
      if (format.fields && Array.isArray(format.fields)) {
        for (const field of format.fields) {
          if (field.path) {
            fieldInfo[field.path] = {
              label: field.label || field.path,
              format: field.format || 'raw',
              description: field.description || '',
              params: field.params  // Include params for token formatting (decimals, symbol)
            };
          }
        }
      }
    }
    // Try KaiSign messages format
    else if (metadata.messages && functionName && metadata.messages[functionName]) {
      const messageFormat = metadata.messages[functionName];
      intent = messageFormat.label || intent;
      
      if (messageFormat.fields && Array.isArray(messageFormat.fields)) {
        for (const field of messageFormat.fields) {
          if (field.path) {
            fieldInfo[field.path] = {
              label: field.label || field.path,
              format: this.convertTypeToFormat(field.type),
              description: field.description || ''
            };
          }
        }
      }
    }
    
    return { intent, fieldInfo };
  }

  /**
   * Convert KaiSign field type to display format
   */
  convertTypeToFormat(type) {
    switch (type) {
      case 'address': return 'address';
      case 'wei': return 'wei';
      case 'uint256': return 'number';
      case 'bytes32': return 'hex';
      default: return 'raw';
    }
  }

  /**
   * Decode parameters with field path resolution
   */
  async decodeParametersWithFieldPaths(data, metadata, functionSignature, functionName, fieldInfo) {
    const params = {};
    const formatted = {};
    const fieldPaths = {};

    try {
      // Find ABI function for decoding
      let abiFunction = null;
      if (metadata.context?.contract?.abi) {
        abiFunction = metadata.context.contract.abi.find(
          item => item.type === 'function' && item.name === functionName
        );
      }
      
      if (abiFunction) {
        // Use ABI for accurate decoding
        const decodedData = await this.decodeWithABI(data, abiFunction);

        // Process each decoded parameter
        const inputs = abiFunction.inputs || [];

        // Handle both array (from ethers) and object (from decodeABIParameters) results
        if (Array.isArray(decodedData)) {
          // Array result - iterate by index
          for (let i = 0; i < decodedData.length && i < inputs.length; i++) {
            const input = inputs[i];
            const value = decodedData[i];
            const paramName = input.name || `param${i}`;

            if (input.type === 'tuple' && input.components) {
              this.processTupleParameter(value, input, paramName, params, formatted, fieldPaths, fieldInfo);
            } else {
              this.processSimpleParameter(value, input, paramName, params, formatted, fieldPaths, fieldInfo);
            }
          }
        } else if (decodedData && typeof decodedData === 'object') {
          // Object result - iterate by input names
          for (let i = 0; i < inputs.length; i++) {
            const input = inputs[i];
            const paramName = input.name || `param${i}`;
            const value = decodedData[paramName];

            if (value !== undefined) {
              if (input.type === 'tuple' && input.components) {
                this.processTupleParameter(value, input, paramName, params, formatted, fieldPaths, fieldInfo);
              } else {
                this.processSimpleParameter(value, input, paramName, params, formatted, fieldPaths, fieldInfo);
              }
            }
          }
        }
      } else {
        // Fallback to simple parameter decoding
        const paramData = data.slice(10);
        const simpleParams = this.decodeABIParameters([{ type: 'bytes' }], paramData);
        
        params.data = paramData;
        formatted.data = {
          label: 'Transaction Data',
          value: paramData,
          format: 'hex'
        };
      }
    } catch (error) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Parameter decoding error:`, error.message);
      
      // Emergency fallback
      params.rawData = data.slice(10);
      formatted.rawData = {
        label: 'Raw Data',
        value: data.slice(10),
        format: 'hex'
      };
    }
    
    return { params, formatted, fieldPaths };
  }

  /**
   * Process tuple parameter with nested field paths
   */
  processTupleParameter(value, inputDef, paramName, params, formatted, fieldPaths, fieldInfo) {
    if (!inputDef.components || !Array.isArray(inputDef.components)) return;
    
    params[paramName] = {};
    
    for (let i = 0; i < inputDef.components.length; i++) {
      const component = inputDef.components[i];
      const componentName = component.name || `field${i}`;
      const fieldPath = `${paramName}.${componentName}`;
      
      if (value && typeof value === 'object' && value[i] !== undefined) {
        const componentValue = this.formatValue(value[i]);
        params[paramName][componentName] = componentValue;
        
        // Get field definition for this path
        const fieldDef = fieldInfo[fieldPath] || fieldInfo[componentName];
        
        formatted[fieldPath] = {
          label: fieldDef?.label || this.toTitleCase(componentName),
          value: componentValue,
          format: fieldDef?.format || this.inferFormatFromType(component.type)
        };
        
        fieldPaths[fieldPath] = {
          paramName,
          componentName,
          type: component.type,
          arrayIndex: i
        };
      }
    }
  }

  /**
   * Process simple parameter
   */
  processSimpleParameter(value, inputDef, paramName, params, formatted, fieldPaths, fieldInfo) {
    const rawValue = this.formatValue(value);
    params[paramName] = rawValue;

    // Get field definition for this parameter
    const fieldDef = fieldInfo[paramName];

    // Apply proper formatting based on field definition
    let displayValue = rawValue;
    if (fieldDef?.format === 'amount' && fieldDef?.params) {
      // Format as token amount with decimals and symbol
      displayValue = this.formatTokenAmountWithParams(rawValue, fieldDef.params);
    }

    formatted[paramName] = {
      label: fieldDef?.label || this.toTitleCase(paramName),
      value: displayValue,
      format: fieldDef?.format || this.inferFormatFromType(inputDef.type),
      description: fieldDef?.description
    };

    fieldPaths[paramName] = {
      paramName,
      type: inputDef.type
    };
  }

  /**
   * Format token amount with decimals (no symbol - symbol comes from intent template)
   */
  formatTokenAmountWithParams(rawValue, params) {
    try {
      const decimals = Number(params.decimals || 18);

      // Convert to string to handle any input type
      let valueStr = String(rawValue);

      // Check for max uint256 (unlimited approval) FIRST before BigInt conversion
      const MAX_UINT256 = '115792089237316195423570985008687907853269984665640564039457584007913129639935';

      // Handle scientific notation (e.g., "1.157920892373162e+77")
      // BigInt() cannot parse scientific notation, so detect and handle it
      if (valueStr.includes('e') || valueStr.includes('E')) {
        // Scientific notation of very large numbers typically means unlimited approval
        return 'Unlimited';
      }

      // Check exact match for max uint256
      if (valueStr === MAX_UINT256) {
        return 'Unlimited';
      }

      // Safe to convert to BigInt now
      const value = BigInt(valueStr);
      const divisor = BigInt(10 ** decimals);
      const integerPart = value / divisor;
      const fractionalPart = value % divisor;

      // Format fractional part with smart truncation
      const fullFraction = fractionalPart.toString().padStart(decimals, '0');
      let fractionalStr = fullFraction.replace(/0+$/, ''); // Remove trailing zeros

      // For small values (< 1), show up to 6 significant digits
      const maxDisplay = 6;
      const minDisplay = 2; // Minimum 2 decimal places for standard amounts
      if (integerPart === 0n && fractionalPart > 0n) {
        const firstNonZero = fullFraction.search(/[1-9]/);
        if (firstNonZero !== -1) {
          const end = Math.min(firstNonZero + maxDisplay, fullFraction.length);
          fractionalStr = fullFraction.slice(0, end).replace(/0+$/, '');
        }
      } else if (fractionalStr.length > maxDisplay) {
        // For larger values, limit to maxDisplay digits
        fractionalStr = fractionalStr.slice(0, maxDisplay);
      }

      // Ensure minimum 2 decimal places for readability (unless very small amount)
      if (fractionalStr.length < minDisplay && integerPart < 1000n) {
        fractionalStr = fullFraction.slice(0, minDisplay);
      }

      // Handle zero case
      if (!fractionalStr) {
        fractionalStr = '0';
      }

      return `${integerPart}.${fractionalStr}`;
    } catch (e) {
      KAISIGN_DEBUG && console.log('[AdvDecoder] formatTokenAmountWithParams error:', e);
      return String(rawValue);
    }
  }

  /**
   * Format decoded value for display
   */
  formatValue(value) {
    if (typeof value === 'object' && value && '_isBigNumber' in value) {
      return value.toString();
    } else if (typeof value === 'object' && value !== null) {
      return JSON.stringify(value);
    } else {
      return String(value || '');
    }
  }

  /**
   * Infer display format from ABI type
   */
  inferFormatFromType(type) {
    if (type === 'address') return 'address';
    if (type.startsWith('uint') || type.startsWith('int')) return 'number';
    if (type.startsWith('bytes')) return 'hex';
    if (type === 'bool') return 'boolean';
    if (type === 'string') return 'string';
    return 'raw';
  }

  /**
   * Simple ABI decoder using available libraries
   */
  async decodeWithABI(data, abiFunction) {
    // Try to use ethers if available
    if (window.ethers?.utils?.Interface) {
      try {
        const iface = new window.ethers.utils.Interface([abiFunction]);
        const result = iface.decodeFunctionData(abiFunction.name, data);
        return Array.from(result);
      } catch (error) {
        KAISIGN_DEBUG && console.log(`[AdvDecoder] Ethers ABI decode failed:`, error.message);
      }
    }
    
    // Fallback to basic parameter decoding
    const paramData = data.slice(10);
    return this.decodeABIParameters(abiFunction.inputs || [], paramData);
  }

  /**
   * Convert string to title case
   */
  toTitleCase(str) {
    return str
      .replace(/([A-Z])/g, ' $1')
      .replace(/^./, (match) => match.toUpperCase())
      .trim();
  }

  /**
   * Get contract metadata with enhanced blob storage integration
   */
  async getContractMetadata(contractAddress, chainId) {
    if (typeof contractAddress !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(contractAddress)) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Skipping metadata fetch for invalid address: ${contractAddress}`);
      return null;
    }
    const cacheKey = `${contractAddress.toLowerCase()}-${chainId}`;
    
    // Check cache first
    if (this.metadataCache[cacheKey]) {
      return this.metadataCache[cacheKey];
    }
    
    if (window.metadataService) {
      const metadata = await window.metadataService.getContractMetadata(contractAddress, chainId);
      if (metadata) {
        this.metadataCache[cacheKey] = metadata;
        return metadata;
      }
    }

    return null;
  }

  /**
   * Process function signatures from metadata
   */
  processFunctionSignatures(metadata) {
    try {
      // Process ABI functions
      if (metadata?.context?.contract?.abi && Array.isArray(metadata.context.contract.abi)) {
        for (const item of metadata.context.contract.abi) {
          if (item.type === 'function') {
            const inputs = item.inputs || [];
            const types = inputs.map(input => input.type).join(',');
            const signature = `${item.name}(${types})`;
            const selector = item.selector || this.calculateFunctionSelector(signature);
            this.functionSignatureCache[selector] = signature;
          }
        }
      }
      
      // Process ERC-7730 display formats
      if (metadata?.display?.formats) {
        for (const signature of Object.keys(metadata.display.formats)) {
          const selector = this.calculateFunctionSelector(signature);
          this.functionSignatureCache[selector] = signature;
        }
      }
      
      // Process KaiSign messages format
      if (metadata?.messages) {
        for (const [functionName, messageData] of Object.entries(metadata.messages)) {
          if (messageData.fields && Array.isArray(messageData.fields)) {
            const paramTypes = this.inferParameterTypes(messageData.fields);
            const signature = `${functionName}(${paramTypes.join(',')})`;
            const selector = this.calculateFunctionSelector(signature);
            this.functionSignatureCache[selector] = signature;
          }
        }
      }
    } catch (error) {
      KAISIGN_DEBUG && console.log(`[AdvDecoder] Function signature processing failed:`, error.message);
    }
  }

  /**
   * Infer parameter types from KaiSign message fields
   */
  inferParameterTypes(fields) {
    const paramTypes = [];
    
    for (const field of fields) {
      if (field.type) {
        let abiType = field.type;
        if (abiType === 'wei') {
          // Intelligent type inference based on field path
          const path = field.path || '';
          if (path.includes('spec') || path.includes('hash') || path.includes('commitment')) {
            abiType = 'bytes32';
          } else {
            abiType = 'uint256';
          }
        }
        paramTypes.push(abiType);
      } else if (field.path !== '$value') {
        // Infer from path context
        const path = field.path || '';
        if (path.includes('address') || path.includes('contract')) {
          paramTypes.push('address');
        } else if (path.includes('amount') || path.includes('bond')) {
          paramTypes.push('uint256');
        } else {
          paramTypes.push('bytes32');
        }
      }
    }
    
    return paramTypes;
  }

  /**
   * Calculate function selector from signature
   */
  calculateFunctionSelector(signature) {
    // Use ethers-like keccak256 if available, otherwise simple hash
    if (window.ethers?.utils?.keccak256) {
      const hash = window.ethers.utils.keccak256(window.ethers.utils.toUtf8Bytes(signature));
      return hash.slice(0, 10);
    }
    
    // Simple fallback (not cryptographically secure, but for demo purposes)
    let hash = 0;
    for (let i = 0; i < signature.length; i++) {
      hash = ((hash << 5) - hash + signature.charCodeAt(i)) & 0xffffffff;
    }
    return '0x' + (Math.abs(hash) >>> 0).toString(16).padStart(8, '0').slice(0, 8);
  }

  /**
   * Extract function selector from calldata
   */
  extractFunctionSelector(data) {
    if (!data || typeof data !== 'string') return null;
    if (!data.startsWith('0x')) data = '0x' + data;
    if (data.length < 10) return null;
    return data.slice(0, 10).toLowerCase();
  }

  /**
   * Substitute intent template placeholders with actual decoded values
   * Handles both simple {paramName} and nested {param.field} paths
   */
  substituteIntentTemplate(template, params, formatted) {
    if (!template || typeof template !== 'string') return template;
    if (!template.includes('{')) return template;

    let result = template;

    // Replace {paramName} or {paramName:format} or {nested.path} patterns
    const regex = /\{([\w.]+)(?::(\w+))?\}/g;
    result = result.replace(regex, (match, paramPath, formatType) => {
      // Helper to get nested value by path (e.g., "data.fromAmount")
      const getNestedValue = (obj, path) => {
        if (!obj) return undefined;
        const parts = path.split('.');
        let value = obj;
        for (const part of parts) {
          if (value === undefined || value === null) return undefined;
          value = value[part];
        }
        return value;
      };

      // Try formatted value first (using path) - these have label/value structure
      const formattedValue = getNestedValue(formatted, paramPath);
      if (formattedValue && typeof formattedValue === 'object' && formattedValue.value !== undefined) {
        if (formatType === 'label') {
          return formattedValue.label || paramPath;
        }
        return formattedValue.value;
      }

      // Fall back to raw params for nested object paths
      const rawValue = getNestedValue(params, paramPath);
      if (rawValue !== undefined && rawValue !== null) {
        // Format BigNumber-like objects
        if (typeof rawValue === 'object' && rawValue._isBigNumber) {
          return rawValue.toString();
        }
        return String(rawValue);
      }

      // Return original placeholder if not found
      return match;
    });

    return result;
  }
}

// Create global instance
const advancedDecoder = new AdvancedTransactionDecoder();

// Export functions globally
window.advancedTransactionDecoder = advancedDecoder;
window.decodeAdvancedTransaction = advancedDecoder.decodeTransaction.bind(advancedDecoder);
window.extractNestedBytecodes = async function(calldata, contractAddress, chainId) {
  const analysis = await advancedDecoder.analyzeNestedCalls(calldata, contractAddress, chainId);
  return analysis.bytecodes;
};
window.getCallHierarchy = async function(calldata, contractAddress, chainId) {
  const analysis = await advancedDecoder.analyzeNestedCalls(calldata, contractAddress, chainId);
  return analysis.calls;
};

console.log('[KaiSign] Advanced transaction decoder ready - Types 0x2 and 0x4 with nested support');

} // End of duplicate-load guard
