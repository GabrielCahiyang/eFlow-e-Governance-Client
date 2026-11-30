/** Polygon Amoy registry signing, live POL balance/gas inspection, and receipt verification. */
import {
  createPublicClient,
  decodeEventLog,
  encodeFunctionData,
  formatEther,
  formatGwei,
  getAddress,
  http,
  keccak256,
  parseEther,
  type Hex,
} from "npm:viem@2.23.6";
import { privateKeyToAccount } from "npm:viem@2.23.6/accounts";
import { polygonAmoy } from "npm:viem@2.23.6/chains";
import { sha256Hex } from "./archive.ts";

export const CHAIN_ID = 80002;
export const DEFAULT_CONTRACT = "0xFF690376c2CA42ce7D64a83b00Cd60723abf470B";
export const DEFAULT_CODE_HASH =
  "0xecc89c434bd92c3faa1ac4c56550bd6865a8ae822937e83086d4df537c026bf4";
export const DEFAULT_RPC_URL = "https://polygon-amoy.drpc.org";
export const DEFAULT_MAX_FEE_POL = "0.03";
export const ESTIMATED_SEAL_GAS_UNITS = 312_000n;
const ZERO_BYTES32: Hex = `0x${"0".repeat(64)}`;

export const PROJECT_ARCHIVE_REGISTRY_ABI = [
  {
    anonymous: false,
    inputs: [
      { indexed: true, internalType: "bytes32", name: "certificate", type: "bytes32" },
      { indexed: true, internalType: "bytes32", name: "project", type: "bytes32" },
      { indexed: false, internalType: "bytes32", name: "digest", type: "bytes32" },
      { indexed: false, internalType: "string", name: "uri", type: "string" },
      { indexed: false, internalType: "bytes32", name: "previous", type: "bytes32" },
      { indexed: false, internalType: "address", name: "publisher", type: "address" },
    ],
    name: "ProjectSealed",
    type: "event",
  },
  {
    inputs: [{ internalType: "bytes32", name: "id", type: "bytes32" }],
    name: "certificate",
    outputs: [
      {
        components: [
          { internalType: "bytes32", name: "project", type: "bytes32" },
          { internalType: "bytes32", name: "digest", type: "bytes32" },
          { internalType: "bytes32", name: "previous", type: "bytes32" },
          { internalType: "string", name: "uri", type: "string" },
          { internalType: "uint64", name: "sealedAt", type: "uint64" },
          { internalType: "address", name: "publisher", type: "address" },
        ],
        internalType: "struct ProjectArchiveRegistry.Certificate",
        name: "",
        type: "tuple",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "publisher",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { internalType: "bytes32", name: "certificate", type: "bytes32" },
      { internalType: "bytes32", name: "project", type: "bytes32" },
      { internalType: "bytes32", name: "digest", type: "bytes32" },
      { internalType: "string", name: "uri", type: "string" },
      { internalType: "bytes32", name: "previous", type: "bytes32" },
    ],
    name: "seal",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
] as const;

export interface SealEnvConfig {
  mode: "live" | "simulation";
  rpcUrl: string;
  contractAddress: string;
  codeHash: string;
  privateKey: string;
  maxFeePol: string;
}

export interface SealWalletHealth {
  publisher_address: string | null;
  balance_wei: string | null;
  balance_pol: string | null;
  gas_price_gwei: string | null;
  estimated_gas_units: number;
  estimated_fee_wei: string | null;
  estimated_fee_pol: string | null;
  max_fee_pol: string;
  estimated_seals_remaining: number | null;
  can_seal: boolean;
  insufficient_balance: boolean;
  fee_exceeds_cap: boolean;
  low_balance: boolean;
  block_reason: string | null;
  contract_address: string | null;
  contract_verified: boolean;
  rpc_connected: boolean;
  rpc_host: string | null;
  block_number: number | null;
  checked_at: string;
}

export interface SealConfiguration {
  mode: "live" | "simulation";
  chain_id: number;
  worker_enabled: boolean;
  configured: boolean;
  message: string;
  wallet: SealWalletHealth;
}

export function readSealEnv(getter: (k: string) => string | undefined): SealEnvConfig {
  const rawMode = (getter("PROJECT_SEAL_MODE") || "live").trim().toLowerCase();
  const mode: "live" | "simulation" = rawMode === "simulation" ? "simulation" : "live";
  const rpcUrl = (getter("PROJECT_SEAL_RPC_URL") || DEFAULT_RPC_URL).trim();
  const contractAddress = (getter("PROJECT_SEAL_CONTRACT") || DEFAULT_CONTRACT).trim();
  const codeHash = (getter("PROJECT_SEAL_CODE_HASH") || DEFAULT_CODE_HASH).trim();
  const privateKey = (
    getter("PROJECT_SEAL_PRIVATE_KEY") ||
    getter("POLYGON_PRIVATE_KEY") ||
    ""
  ).trim();
  const maxFeePol = (getter("PROJECT_SEAL_MAX_FEE_POL") || DEFAULT_MAX_FEE_POL).trim();
  return { mode, rpcUrl, contractAddress, codeHash, privateKey, maxFeePol };
}

export function normalizePrivateKey(raw: string): Hex | null {
  const clean = raw
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim()
    .replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) return null;
  return `0x${clean}` as Hex;
}

export function formatPolFixed(wei: bigint, decimals = 6): string {
  const full = formatEther(wei);
  const [whole, frac = ""] = full.split(".");
  if (!frac) return `${whole}.0000`;
  const trimmed = frac.slice(0, decimals).replace(/0+$/, "");
  const padded = trimmed.length < 4 ? frac.slice(0, 4).padEnd(4, "0") : trimmed;
  return `${whole}.${padded}`;
}

export async function identifier(kind: "certificate" | "project", value: string): Promise<Hex> {
  const normalizedUuid = value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalizedUuid)) {
    throw new Error(`Invalid ${kind} identifier.`);
  }
  const digest = await sha256Hex(new TextEncoder().encode(`eflow-${kind}:${normalizedUuid}`));
  return `0x${digest}` as Hex;
}

function makeClient(rpcUrl: string) {
  return createPublicClient({
    chain: polygonAmoy,
    transport: http(rpcUrl, { timeout: 15_000, retryCount: 1 }),
  });
}

function rpcHost(rpcUrl: string): string | null {
  try {
    return new URL(rpcUrl).hostname;
  } catch {
    return null;
  }
}

export function evaluateWalletReadiness(params: {
  mode: "live" | "simulation";
  configured: boolean;
  rpcConnected: boolean;
  chainMatches: boolean;
  contractVerified: boolean;
  publisherMatches: boolean;
  balanceWei: bigint | null;
  gasPriceWei: bigint | null;
  maxFeePol: string;
}): {
  estimatedFeeWei: bigint | null;
  estimatedFeePol: string | null;
  balancePol: string | null;
  gasPriceGwei: string | null;
  estimatedSealsRemaining: number | null;
  insufficientBalance: boolean;
  feeExceedsCap: boolean;
  lowBalance: boolean;
  canSeal: boolean;
  blockReason: string | null;
} {
  let maxFeeWei: bigint;
  try {
    maxFeeWei = parseEther(params.maxFeePol || DEFAULT_MAX_FEE_POL);
  } catch {
    maxFeeWei = parseEther(DEFAULT_MAX_FEE_POL);
  }

  const estimatedFeeWei =
    params.gasPriceWei !== null ? ESTIMATED_SEAL_GAS_UNITS * params.gasPriceWei : null;
  const balancePol = params.balanceWei !== null ? formatPolFixed(params.balanceWei, 6) : null;
  const estimatedFeePol =
    estimatedFeeWei !== null ? formatPolFixed(estimatedFeeWei, 6) : null;
  const gasPriceGwei =
    params.gasPriceWei !== null
      ? Number(formatGwei(params.gasPriceWei)).toFixed(2)
      : null;

  const insufficientBalance =
    params.balanceWei !== null &&
    estimatedFeeWei !== null &&
    params.balanceWei < estimatedFeeWei;
  const feeExceedsCap =
    estimatedFeeWei !== null && estimatedFeeWei > maxFeeWei;
  const estimatedSealsRemaining =
    params.balanceWei !== null && estimatedFeeWei !== null && estimatedFeeWei > 0n
      ? Number(params.balanceWei / estimatedFeeWei)
      : null;
  const lowBalance =
    !insufficientBalance &&
    estimatedSealsRemaining !== null &&
    estimatedSealsRemaining < 5;

  if (params.mode === "simulation") {
    return {
      estimatedFeeWei,
      estimatedFeePol,
      balancePol,
      gasPriceGwei,
      estimatedSealsRemaining,
      insufficientBalance: false,
      feeExceedsCap: false,
      lowBalance: false,
      canSeal: true,
      blockReason: null,
    };
  }

  let blockReason: string | null = null;
  if (!params.configured) {
    blockReason =
      "Publisher wallet key (PROJECT_SEAL_PRIVATE_KEY) is not configured in Supabase Edge Function Secrets.";
  } else if (!params.rpcConnected) {
    blockReason =
      "Polygon Amoy RPC is currently unreachable. Retry in a moment.";
  } else if (!params.chainMatches) {
    blockReason = "Configured RPC is not Polygon Amoy (chain 80002).";
  } else if (!params.contractVerified) {
    blockReason =
      "Deployed ProjectArchiveRegistry bytecode does not match the reviewed code hash.";
  } else if (!params.publisherMatches) {
    blockReason =
      "Configured publisher wallet is not authorized by the deployed Amoy registry contract.";
  } else if (feeExceedsCap) {
    blockReason = `Current Amoy gas cost (~${estimatedFeePol} POL) exceeds the ${params.maxFeePol} POL safety cap. Retry when fees fall.`;
  } else if (insufficientBalance) {
    blockReason = `Insufficient Polygon Amoy POL: wallet has ${balancePol} POL, but sealing requires ~${estimatedFeePol} POL. Top up the publisher wallet before sealing.`;
  }

  return {
    estimatedFeeWei,
    estimatedFeePol,
    balancePol,
    gasPriceGwei,
    estimatedSealsRemaining,
    insufficientBalance,
    feeExceedsCap,
    lowBalance,
    canSeal: blockReason === null,
    blockReason,
  };
}

export async function getConfiguration(env: SealEnvConfig): Promise<SealConfiguration> {
  const checkedAt = new Date().toISOString();
  const normalizedKey = normalizePrivateKey(env.privateKey);
  const checksumContract = env.contractAddress
    ? (() => {
        try {
          return getAddress(env.contractAddress);
        } catch {
          return null;
        }
      })()
    : null;
  const configured = Boolean(checksumContract && env.codeHash && normalizedKey);
  const publisherAddress = normalizedKey
    ? privateKeyToAccount(normalizedKey).address
    : null;

  let rpcConnected = false;
  let chainMatches = false;
  let contractVerified = false;
  let publisherMatches = false;
  let blockNumber: number | null = null;
  let balanceWei: bigint | null = null;
  let gasPriceWei: bigint | null = null;

  if (env.mode === "live" && checksumContract) {
    try {
      const client = makeClient(env.rpcUrl);
      const [chainId, block, gasPrice, code, balance, onChainPublisher] =
        await Promise.all([
          client.getChainId(),
          client.getBlockNumber(),
          client.getGasPrice(),
          client.getCode({ address: checksumContract }),
          publisherAddress
            ? client.getBalance({ address: publisherAddress })
            : Promise.resolve(null),
          client
            .readContract({
              address: checksumContract,
              abi: PROJECT_ARCHIVE_REGISTRY_ABI,
              functionName: "publisher",
            })
            .catch(() => null),
        ]);
      rpcConnected = true;
      chainMatches = chainId === CHAIN_ID;
      blockNumber = Number(block);
      gasPriceWei = gasPrice;
      balanceWei = balance;
      contractVerified = Boolean(
        code &&
          code !== "0x" &&
          keccak256(code).toLowerCase() === env.codeHash.toLowerCase(),
      );
      publisherMatches = Boolean(
        publisherAddress &&
          typeof onChainPublisher === "string" &&
          onChainPublisher.toLowerCase() === publisherAddress.toLowerCase(),
      );
    } catch {
      rpcConnected = false;
    }
  }

  const readiness = evaluateWalletReadiness({
    mode: env.mode,
    configured,
    rpcConnected,
    chainMatches,
    contractVerified,
    publisherMatches,
    balanceWei,
    gasPriceWei,
    maxFeePol: env.maxFeePol,
  });

  const wallet: SealWalletHealth = {
    publisher_address: publisherAddress,
    balance_wei: balanceWei !== null ? balanceWei.toString() : null,
    balance_pol: readiness.balancePol,
    gas_price_gwei: readiness.gasPriceGwei,
    estimated_gas_units: Number(ESTIMATED_SEAL_GAS_UNITS),
    estimated_fee_wei:
      readiness.estimatedFeeWei !== null
        ? readiness.estimatedFeeWei.toString()
        : null,
    estimated_fee_pol: readiness.estimatedFeePol,
    max_fee_pol: env.maxFeePol,
    estimated_seals_remaining: readiness.estimatedSealsRemaining,
    can_seal: readiness.canSeal,
    insufficient_balance: readiness.insufficientBalance,
    fee_exceeds_cap: readiness.feeExceedsCap,
    low_balance: readiness.lowBalance,
    block_reason: readiness.blockReason,
    contract_address: checksumContract,
    contract_verified: contractVerified,
    rpc_connected: rpcConnected,
    rpc_host: rpcHost(env.rpcUrl),
    block_number: blockNumber,
    checked_at: checkedAt,
  };

  const message =
    env.mode === "simulation"
      ? "Simulation only. No files become public and no blockchain certificate is created."
      : readiness.blockReason
        ? readiness.blockReason
        : readiness.lowBalance
          ? `Polygon Amoy sealing ready (${readiness.balancePol} POL — low balance, ~${readiness.estimatedSealsRemaining} seals left).`
          : `Polygon Amoy sealing ready (${readiness.balancePol} POL · ~${readiness.estimatedFeePol} POL/seal).`;

  return {
    mode: env.mode,
    chain_id: CHAIN_ID,
    worker_enabled: true,
    configured,
    message,
    wallet,
  };
}

async function getVerifiedContractContext(env: SealEnvConfig) {
  const normalizedKey = normalizePrivateKey(env.privateKey);
  if (env.mode !== "live" || !normalizedKey || !env.contractAddress || !env.codeHash) {
    throw new Error(
      "Configure the reviewed Amoy contract and publisher wallet before live publication.",
    );
  }
  const client = makeClient(env.rpcUrl);
  const account = privateKeyToAccount(normalizedKey);
  const contractAddress = getAddress(env.contractAddress);
  const [chainId, code] = await Promise.all([
    client.getChainId(),
    client.getCode({ address: contractAddress }),
  ]);
  if (chainId !== CHAIN_ID) {
    throw new Error("The project registry must use Polygon Amoy (80002).");
  }
  if (
    !code ||
    code === "0x" ||
    keccak256(code).toLowerCase() !== env.codeHash.toLowerCase()
  ) {
    throw new Error(
      "The deployed registry code does not match the reviewed deployment.",
    );
  }
  return { client, account, contractAddress };
}

export async function signSnapshot(
  env: SealEnvConfig,
  snapshot: Record<string, unknown>,
) {
  const { client, account, contractAddress } = await getVerifiedContractContext(env);
  const onChainPublisher = await client.readContract({
    address: contractAddress,
    abi: PROJECT_ARCHIVE_REGISTRY_ABI,
    functionName: "publisher",
  });
  if (onChainPublisher.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error("This wallet is not the registry publisher.");
  }

  const certId = await identifier("certificate", String(snapshot.id));
  const projectId = await identifier("project", String(snapshot.project_id));
  const digestHex = `0x${String(snapshot.manifest_hash).replace(/^0x/i, "")}` as Hex;
  const archiveUri = String(snapshot.archive_uri);
  const prevId = snapshot.previous_id
    ? await identifier("certificate", String(snapshot.previous_id))
    : ZERO_BYTES32;

  const data = encodeFunctionData({
    abi: PROJECT_ARCHIVE_REGISTRY_ABI,
    functionName: "seal",
    args: [certId, projectId, digestHex, archiveUri, prevId],
  });

  const [nonce, estimatedGas, gasPrice, balance] = await Promise.all([
    client.getTransactionCount({ address: account.address, blockTag: "pending" }),
    client.estimateGas({ account: account.address, to: contractAddress, data }),
    client.getGasPrice(),
    client.getBalance({ address: account.address }),
  ]);

  const gas = (estimatedGas * 120n) / 100n;
  const feeWei = gas * gasPrice;
  const maxFeeWei = parseEther(env.maxFeePol || DEFAULT_MAX_FEE_POL);
  if (feeWei > maxFeeWei) {
    throw new Error(
      `Amoy transaction fee (~${formatPolFixed(feeWei, 6)} POL) exceeds the ${env.maxFeePol} POL limit. Retry when fees fall.`,
    );
  }
  if (balance < feeWei) {
    throw new Error(
      `Insufficient Amoy POL: wallet has ${formatPolFixed(balance, 6)} POL, but this seal requires ~${formatPolFixed(feeWei, 6)} POL.`,
    );
  }

  const signedTx = await account.signTransaction({
    type: "legacy",
    nonce,
    to: contractAddress,
    data,
    gas,
    gasPrice,
    value: 0n,
    chainId: CHAIN_ID,
  });
  const txHash = keccak256(signedTx);

  return {
    state: "broadcast",
    tx_hash: txHash,
    signed_tx: signedTx,
    nonce,
    publisher: account.address,
    contract_address: contractAddress,
    chain_id: CHAIN_ID,
    error: null,
  };
}

export async function reconcileSnapshot(
  env: SealEnvConfig,
  snapshot: Record<string, unknown>,
) {
  const { client, contractAddress } = await getVerifiedContractContext(env);
  const txHash = String(snapshot.tx_hash) as Hex;
  const signedTx = String(snapshot.signed_tx) as Hex;

  let receipt = null;
  try {
    receipt = await client.getTransactionReceipt({ hash: txHash });
  } catch {
    receipt = null;
  }

  if (!receipt) {
    try {
      const actual = await client.sendRawTransaction({ serializedTransaction: signedTx });
      if (actual.toLowerCase() !== txHash.toLowerCase()) {
        throw new Error("The broadcast transaction identity did not match.");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      if (
        !msg.includes("already known") &&
        !msg.includes("known transaction") &&
        !msg.includes("nonce too low")
      ) {
        throw err;
      }
    }
    return { state: "confirming", error: null };
  }

  const [tx, block, finalized] = await Promise.all([
    client.getTransaction({ hash: txHash }),
    client.getBlock({ blockNumber: receipt.blockNumber }),
    client.getBlock({ blockTag: "finalized" }),
  ]);

  const expectedContract = String(snapshot.contract_address).toLowerCase();
  const expectedPublisher = String(snapshot.publisher).toLowerCase();
  if (
    !tx.to ||
    tx.to.toLowerCase() !== expectedContract ||
    tx.from.toLowerCase() !== expectedPublisher ||
    Number(tx.chainId) !== CHAIN_ID
  ) {
    throw new Error(
      "The blockchain transaction has the wrong contract, network or publisher.",
    );
  }

  if (!block.hash || block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    return { state: "confirming", error: "Waiting for a stable chain receipt." };
  }

  const finalizedNum = finalized.number ?? 0n;
  if (receipt.status !== "success") {
    if (finalizedNum < receipt.blockNumber) {
      return { state: "confirming", error: null };
    }
    return {
      state: "failed",
      reverted: true,
      block_number: Number(receipt.blockNumber),
      block_hash: receipt.blockHash,
      error:
        "Amoy rejected this transaction. Review and retry; the failed attempt stays recorded.",
    };
  }

  const certId = await identifier("certificate", String(snapshot.id));
  const projectId = await identifier("project", String(snapshot.project_id));
  const digestHex = `0x${String(snapshot.manifest_hash).replace(/^0x/i, "")}`.toLowerCase();
  const archiveUri = String(snapshot.archive_uri);
  const expectedPrev = snapshot.previous_id
    ? (await identifier("certificate", String(snapshot.previous_id))).toLowerCase()
    : ZERO_BYTES32;

  const matchingLogs = receipt.logs.filter((log) => {
    if (log.address.toLowerCase() !== expectedContract) return false;
    try {
      const decoded = decodeEventLog({
        abi: PROJECT_ARCHIVE_REGISTRY_ABI,
        data: log.data,
        topics: log.topics,
      });
      if (decoded.eventName !== "ProjectSealed") return false;
      const args = decoded.args;
      return (
        args.certificate.toLowerCase() === certId.toLowerCase() &&
        args.project.toLowerCase() === projectId.toLowerCase() &&
        args.digest.toLowerCase() === digestHex &&
        args.uri === archiveUri &&
        args.previous.toLowerCase() === expectedPrev &&
        args.publisher.toLowerCase() === expectedPublisher
      );
    } catch {
      return false;
    }
  });

  if (matchingLogs.length !== 1) {
    throw new Error(
      "The blockchain receipt does not match this reviewed project archive.",
    );
  }

  const saved = await client.readContract({
    address: contractAddress,
    abi: PROJECT_ARCHIVE_REGISTRY_ABI,
    functionName: "certificate",
    args: [certId],
  });

  if (
    saved.project.toLowerCase() !== projectId.toLowerCase() ||
    saved.digest.toLowerCase() !== digestHex ||
    saved.previous.toLowerCase() !== expectedPrev ||
    saved.uri !== archiveUri ||
    saved.sealedAt <= 0n ||
    saved.publisher.toLowerCase() !== expectedPublisher
  ) {
    throw new Error("The registry record does not match this project archive.");
  }

  if (finalizedNum < receipt.blockNumber) {
    return { state: "confirming", error: null };
  }

  return {
    state: "confirmed",
    block_number: Number(receipt.blockNumber),
    block_hash: receipt.blockHash,
    error: null,
  };
}
