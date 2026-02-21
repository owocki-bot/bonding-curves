/**
 * Bonding Curves
 * 
 * Create tokens with automated market maker bonding curves.
 * Price = f(supply) - increases with buys, decreases with sells.
 * 5% fee on all trades.
 */

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// Config
const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const TREASURY_ADDRESS = process.env.TREASURY_ADDRESS || '0xccD7200024A8B5708d381168ec2dB0DC587af83F';
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY?.trim();
const FEE_PERCENT = 5n;
const PRECISION = 1000000n; // 6 decimal precision

let provider = null;
let wallet = null;

function getProvider() {
  if (!provider) provider = new ethers.JsonRpcProvider(BASE_RPC);
  return provider;
}

function getWallet() {
  if (!wallet && TREASURY_PRIVATE_KEY) {
    wallet = new ethers.Wallet(TREASURY_PRIVATE_KEY, getProvider());
  }
  return wallet;
}

// Storage
const curves = new Map();       // Bonding curve tokens
const balances = new Map();     // address -> { tokenId -> balance }
const trades = new Map();       // Trade history

// Helpers
function formatETH(wei) {
  return parseFloat(ethers.formatEther(wei.toString())).toFixed(6) + ' ETH';
}

function parseETH(ethString) {
  const cleaned = ethString.toString().replace(' ETH', '').trim();
  return ethers.parseEther(cleaned);
}

function formatTokens(amount, decimals = 6) {
  const num = Number(amount) / Number(PRECISION);
  return num.toFixed(decimals);
}

function parseTokens(tokenString) {
  const num = parseFloat(tokenString);
  return BigInt(Math.floor(num * Number(PRECISION)));
}

// Bonding curve math (linear: price = basePrice + slope * supply)
function calculateBuyPrice(curve, tokenAmount) {
  const supply = BigInt(curve.supply);
  const basePrice = BigInt(curve.basePrice);
  const slope = BigInt(curve.slope);
  
  // Price for first token at current supply
  const startPrice = basePrice + (slope * supply) / PRECISION;
  // Price for last token at new supply
  const endPrice = basePrice + (slope * (supply + tokenAmount)) / PRECISION;
  // Average price * amount (integral of linear function)
  const totalCost = ((startPrice + endPrice) * tokenAmount) / (2n * PRECISION);
  
  return totalCost;
}

function calculateSellReturn(curve, tokenAmount) {
  const supply = BigInt(curve.supply);
  const basePrice = BigInt(curve.basePrice);
  const slope = BigInt(curve.slope);
  
  if (tokenAmount > supply) {
    return 0n;
  }
  
  // Price for last token at current supply
  const startPrice = basePrice + (slope * supply) / PRECISION;
  // Price for first token at new supply
  const endPrice = basePrice + (slope * (supply - tokenAmount)) / PRECISION;
  // Average price * amount
  const totalReturn = ((startPrice + endPrice) * tokenAmount) / (2n * PRECISION);
  
  return totalReturn;
}

function getCurrentPrice(curve) {
  const supply = BigInt(curve.supply);
  const basePrice = BigInt(curve.basePrice);
  const slope = BigInt(curve.slope);
  
  return basePrice + (slope * supply) / PRECISION;
}

function getBalance(address, tokenId) {
  const key = `${address.toLowerCase()}_${tokenId}`;
  return balances.get(key) || 0n;
}

function setBalance(address, tokenId, amount) {
  const key = `${address.toLowerCase()}_${tokenId}`;
  balances.set(key, BigInt(amount));
}

// Verify ETH transfer
async function verifyETHTransfer(txHash, minAmount) {
  try {
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) return { valid: false, error: 'Transaction not found' };

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) return { valid: false, error: 'Transaction failed' };

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return { valid: false, error: 'Not sent to treasury' };
    }

    if (tx.value < minAmount) {
      return { valid: false, error: `Amount too low: ${formatETH(tx.value)}, need ${formatETH(minAmount)}` };
    }

    return {
      valid: true,
      from: tx.from.toLowerCase(),
      amount: tx.value.toString(),
      blockNumber: receipt.blockNumber
    };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

// ============================================================================
// API: CURVES
// ============================================================================

// Create new bonding curve token

// ============================================================================
// WHITELIST MIDDLEWARE
// ============================================================================

let _whitelistCache = null;
let _whitelistCacheTime = 0;
const WHITELIST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function fetchWhitelist() {
  const now = Date.now();
  if (_whitelistCache && (now - _whitelistCacheTime) < WHITELIST_CACHE_TTL) {
    return _whitelistCache;
  }
  try {
    const res = await fetch('https://www.owockibot.xyz/api/whitelist');
    const data = await res.json();
    _whitelistCache = new Set(data.map(e => (e.address || e).toLowerCase()));
    _whitelistCacheTime = now;
    return _whitelistCache;
  } catch (err) {
    console.error('Whitelist fetch failed:', err.message);
    if (_whitelistCache) return _whitelistCache;
    return new Set();
  }
}

function requireWhitelist(addressField = 'address') {
  return async (req, res, next) => {
    const addr = req.body?.[addressField] || req.body?.creator || req.body?.participant || req.body?.sender || req.body?.from || req.body?.address;
    if (!addr) {
      return res.status(400).json({ error: 'Address required' });
    }
    const whitelist = await fetchWhitelist();
    if (!whitelist.has(addr.toLowerCase())) {
      return res.status(403).json({ error: 'Invite-only. Tag @owockibot on X to request access.' });
    }
    next();
  };
}


app.post('/curves', requireWhitelist(), (req, res) => {
  const { name, symbol, basePrice, slope } = req.body;

  if (!name || !symbol) {
    return res.status(400).json({ 
      error: 'name and symbol required',
      example: { name: 'My Token', symbol: 'MYT', basePrice: '0.0001', slope: '0.00001' }
    });
  }

  let basePriceWei, slopeWei;
  try {
    basePriceWei = parseETH(basePrice || '0.0001'); // Default 0.0001 ETH base
    slopeWei = parseETH(slope || '0.00001');       // Default 0.00001 ETH per token
  } catch (e) {
    return res.status(400).json({ error: 'Invalid price format' });
  }

  const curve = {
    id: uuidv4(),
    name,
    symbol: symbol.toUpperCase(),
    basePrice: basePriceWei.toString(),
    slope: slopeWei.toString(),
    supply: '0',
    reserveBalance: '0',
    createdAt: Date.now()
  };

  curves.set(curve.id, curve);
  console.log(`[CURVE CREATED] ${curve.id}: ${name} (${symbol})`);
  
  res.status(201).json({
    ...curve,
    currentPrice: formatETH(getCurrentPrice(curve)),
    supplyFormatted: formatTokens(curve.supply)
  });
});

// List curves
app.get('/curves', (req, res) => {
  const results = Array.from(curves.values()).map(c => ({
    ...c,
    currentPrice: formatETH(getCurrentPrice(c)),
    supplyFormatted: formatTokens(c.supply),
    reserveFormatted: formatETH(c.reserveBalance)
  }));
  
  results.sort((a, b) => b.createdAt - a.createdAt);
  res.json(results);
});

// Get curve details
app.get('/curves/:id', (req, res) => {
  const curve = curves.get(req.params.id);
  if (!curve) return res.status(404).json({ error: 'Curve not found' });

  // Get recent trades for this curve
  const curveTrades = Array.from(trades.values())
    .filter(t => t.curveId === curve.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 20);

  res.json({
    ...curve,
    currentPrice: formatETH(getCurrentPrice(curve)),
    supplyFormatted: formatTokens(curve.supply),
    reserveFormatted: formatETH(curve.reserveBalance),
    recentTrades: curveTrades
  });
});

// Get price quote for buying
app.get('/curves/:id/quote/buy', (req, res) => {
  const curve = curves.get(req.params.id);
  if (!curve) return res.status(404).json({ error: 'Curve not found' });

  const { amount } = req.query;
  if (!amount) {
    return res.status(400).json({ error: 'amount query param required' });
  }

  const tokenAmount = parseTokens(amount);
  const grossCost = calculateBuyPrice(curve, tokenAmount);
  const fee = (grossCost * FEE_PERCENT) / 100n;
  const totalCost = grossCost + fee;

  res.json({
    tokenAmount: formatTokens(tokenAmount),
    grossCost: formatETH(grossCost),
    fee: formatETH(fee) + ' (5%)',
    totalCost: formatETH(totalCost),
    pricePerToken: formatETH((totalCost * PRECISION) / tokenAmount),
    sendTo: TREASURY_ADDRESS
  });
});

// Get price quote for selling
app.get('/curves/:id/quote/sell', (req, res) => {
  const curve = curves.get(req.params.id);
  if (!curve) return res.status(404).json({ error: 'Curve not found' });

  const { amount, address } = req.query;
  if (!amount) {
    return res.status(400).json({ error: 'amount query param required' });
  }

  const tokenAmount = parseTokens(amount);
  
  // Check balance if address provided
  if (address) {
    const balance = getBalance(address, curve.id);
    if (tokenAmount > balance) {
      return res.status(400).json({ 
        error: 'Insufficient balance',
        balance: formatTokens(balance),
        requested: formatTokens(tokenAmount)
      });
    }
  }

  const grossReturn = calculateSellReturn(curve, tokenAmount);
  const fee = (grossReturn * FEE_PERCENT) / 100n;
  const netReturn = grossReturn - fee;

  res.json({
    tokenAmount: formatTokens(tokenAmount),
    grossReturn: formatETH(grossReturn),
    fee: formatETH(fee) + ' (5%)',
    netReturn: formatETH(netReturn),
    pricePerToken: formatETH((netReturn * PRECISION) / tokenAmount)
  });
});

// ============================================================================
// API: TRADING
// ============================================================================

// Buy tokens
app.post('/curves/:id/buy', requireWhitelist(), async (req, res) => {
  const curve = curves.get(req.params.id);
  if (!curve) return res.status(404).json({ error: 'Curve not found' });

  const { txHash, tokenAmount, buyer } = req.body;
  const isMock = req.query.mock === 'true';

  if (!txHash || !tokenAmount) {
    return res.status(400).json({ 
      error: 'txHash and tokenAmount required',
      instructions: {
        step1: 'GET /curves/:id/quote/buy?amount=100 to get price',
        step2: 'Send totalCost ETH to ' + TREASURY_ADDRESS,
        step3: 'POST here with { txHash, tokenAmount }'
      }
    });
  }

  // Check duplicate tx
  const existingTx = Array.from(trades.values())
    .find(t => t.txHash?.toLowerCase() === txHash.toLowerCase());
  if (existingTx) {
    return res.status(400).json({ error: 'Transaction already used' });
  }

  const tokens = parseTokens(tokenAmount);
  const grossCost = calculateBuyPrice(curve, tokens);
  const fee = (grossCost * FEE_PERCENT) / 100n;
  const totalCost = grossCost + fee;

  let buyerAddress, blockNumber;

  if (!isMock) {
    // Verify on-chain
    const verification = await verifyETHTransfer(txHash, totalCost);
    if (!verification.valid) {
      return res.status(400).json({ 
        error: 'Verification failed', 
        details: verification.error,
        required: formatETH(totalCost)
      });
    }
    buyerAddress = verification.from;
    blockNumber = verification.blockNumber;
  } else {
    // Mock mode: use fake data
    buyerAddress = buyer || '0x' + '1'.repeat(40);
    blockNumber = 12345678;
  }

  // Update curve state
  curve.supply = (BigInt(curve.supply) + tokens).toString();
  curve.reserveBalance = (BigInt(curve.reserveBalance) + grossCost).toString();
  curves.set(curve.id, curve);

  // Update buyer balance
  const oldBalance = getBalance(buyerAddress, curve.id);
  setBalance(buyerAddress, curve.id, oldBalance + tokens);

  // Record trade
  const trade = {
    id: uuidv4(),
    curveId: curve.id,
    type: 'buy',
    address: buyerAddress,
    tokenAmount: tokens.toString(),
    tokenAmountFormatted: formatTokens(tokens),
    ethAmount: grossCost.toString(),
    ethAmountFormatted: formatETH(grossCost),
    fee: fee.toString(),
    feeFormatted: formatETH(fee),
    txHash,
    blockNumber,
    mock: isMock || undefined,
    createdAt: Date.now()
  };
  trades.set(trade.id, trade);

  console.log(`[BUY] ${buyerAddress.slice(0, 10)}... bought ${formatTokens(tokens)} ${curve.symbol} for ${formatETH(totalCost)}${isMock ? ' (MOCK)' : ''}`);

  res.status(201).json({
    trade,
    mock: isMock || undefined,
    newBalance: formatTokens(getBalance(buyerAddress, curve.id)),
    newPrice: formatETH(getCurrentPrice(curve)),
    newSupply: formatTokens(curve.supply)
  });
});

// Sell tokens
app.post('/curves/:id/sell', requireWhitelist(), async (req, res) => {
  const curve = curves.get(req.params.id);
  if (!curve) return res.status(404).json({ error: 'Curve not found' });

  const { address, tokenAmount, signature } = req.body;

  if (!address || !tokenAmount) {
    return res.status(400).json({ 
      error: 'address and tokenAmount required',
      note: 'For now, sells are trusted. Signature verification coming soon.'
    });
  }

  if (!ethers.isAddress(address)) {
    return res.status(400).json({ error: 'Invalid address' });
  }

  const tokens = parseTokens(tokenAmount);
  const balance = getBalance(address, curve.id);

  if (tokens > balance) {
    return res.status(400).json({ 
      error: 'Insufficient balance',
      balance: formatTokens(balance),
      requested: formatTokens(tokens)
    });
  }

  const grossReturn = calculateSellReturn(curve, tokens);
  const fee = (grossReturn * FEE_PERCENT) / 100n;
  const netReturn = grossReturn - fee;

  // Check reserve has enough
  if (netReturn > BigInt(curve.reserveBalance)) {
    return res.status(400).json({ error: 'Insufficient reserve' });
  }

  if (!getWallet()) {
    return res.status(500).json({ error: 'Wallet not configured' });
  }

  try {
    // Send ETH to seller
    const tx = await getWallet().sendTransaction({
      to: address,
      value: netReturn
    });

    // Update curve state
    curve.supply = (BigInt(curve.supply) - tokens).toString();
    curve.reserveBalance = (BigInt(curve.reserveBalance) - grossReturn).toString();
    curves.set(curve.id, curve);

    // Update balance
    setBalance(address, curve.id, balance - tokens);

    // Record trade
    const trade = {
      id: uuidv4(),
      curveId: curve.id,
      type: 'sell',
      address: address.toLowerCase(),
      tokenAmount: tokens.toString(),
      tokenAmountFormatted: formatTokens(tokens),
      ethAmount: grossReturn.toString(),
      ethAmountFormatted: formatETH(grossReturn),
      fee: fee.toString(),
      feeFormatted: formatETH(fee),
      netReturn: netReturn.toString(),
      netReturnFormatted: formatETH(netReturn),
      txHash: tx.hash,
      createdAt: Date.now()
    };
    trades.set(trade.id, trade);

    console.log(`[SELL] ${address.slice(0, 10)}... sold ${formatTokens(tokens)} ${curve.symbol} for ${formatETH(netReturn)}`);

    res.json({
      trade,
      newBalance: formatTokens(getBalance(address, curve.id)),
      newPrice: formatETH(getCurrentPrice(curve)),
      newSupply: formatTokens(curve.supply),
      txHash: tx.hash,
      basescanUrl: `https://basescan.org/tx/${tx.hash}`
    });
  } catch (err) {
    res.status(500).json({ error: 'Sell failed', details: err.message });
  }
});

// Get balance
app.get('/balances/:address', (req, res) => {
  const { address } = req.params;
  
  if (!ethers.isAddress(address)) {
    return res.status(400).json({ error: 'Invalid address' });
  }

  const addr = address.toLowerCase();
  const holdings = [];

  for (const [curveId, curve] of curves.entries()) {
    const balance = getBalance(addr, curveId);
    if (balance > 0n) {
      holdings.push({
        curveId,
        name: curve.name,
        symbol: curve.symbol,
        balance: balance.toString(),
        balanceFormatted: formatTokens(balance),
        currentValue: formatETH(calculateSellReturn(curve, balance))
      });
    }
  }

  res.json({ address: addr, holdings });
});

// ============================================================================
// UTILITY
// ============================================================================

app.get('/stats', (req, res) => {
  const allCurves = Array.from(curves.values());
  const allTrades = Array.from(trades.values());
  const totalVolume = allTrades.reduce((sum, t) => sum + BigInt(t.ethAmount), 0n);
  const totalFees = allTrades.reduce((sum, t) => sum + BigInt(t.fee), 0n);
  const totalReserve = allCurves.reduce((sum, c) => sum + BigInt(c.reserveBalance), 0n);

  res.json({
    curves: allCurves.length,
    totalTrades: allTrades.length,
    totalVolume: formatETH(totalVolume),
    totalFees: formatETH(totalFees),
    totalReserve: formatETH(totalReserve)
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    platform: 'Bonding Curves',
    description: 'Token bonding curves with automated pricing',
    network: 'Base',
    treasury: TREASURY_ADDRESS,
    payoutsEnabled: !!TREASURY_PRIVATE_KEY,
    fee: '5%'
  });
});

// Agent docs for LLMs
app.get('/agent', (req, res) => {
  res.json({
    name: 'Bonding Curves',
    description: 'Create tokens with automated market maker bonding curves. Price = basePrice + slope × supply. Price increases with buys, decreases with sells. Linear bonding curve ensures predictable pricing.',
    network: 'Base Mainnet',
    treasury_fee: '5%',
    treasury_address: TREASURY_ADDRESS,
    endpoints: [
      { method: 'POST', path: '/curves', description: 'Create a new bonding curve token', body: { name: 'string', symbol: 'TKN', basePrice: '0.0001', slope: '0.00001' } },
      { method: 'GET', path: '/curves', description: 'List all bonding curve tokens' },
      { method: 'GET', path: '/curves/:id', description: 'Get curve details with recent trades' },
      { method: 'GET', path: '/curves/:id/quote/buy?amount=', description: 'Get price quote for buying tokens' },
      { method: 'GET', path: '/curves/:id/quote/sell?amount=&address=', description: 'Get price quote for selling tokens' },
      { method: 'POST', path: '/curves/:id/buy', description: 'Buy tokens (requires ETH payment tx)', body: { txHash: '0x...', tokenAmount: '100' } },
      { method: 'POST', path: '/curves/:id/sell', description: 'Sell tokens for ETH', body: { address: '0x...', tokenAmount: '50' } },
      { method: 'GET', path: '/balances/:address', description: 'Get all token holdings for an address' },
      { method: 'GET', path: '/stats', description: 'Get platform statistics' }
    ],
    example_flow: [
      '1. POST /curves { name: "MyToken", symbol: "MYT", basePrice: "0.0001", slope: "0.00001" }',
      '2. GET /curves/:id/quote/buy?amount=100 → see cost + fee',
      '3. Send ETH to treasury address shown in quote',
      '4. POST /curves/:id/buy { txHash: "0x...", tokenAmount: "100" }',
      '5. GET /balances/:address → verify holdings',
      '6. POST /curves/:id/sell { address, tokenAmount: "50" } → receive ETH'
    ],
    x402_enabled: false
  });
});

// Frontend
app.get('/', (req, res) => {
  const allCurves = Array.from(curves.values());
  const totalTrades = trades.size;
  const totalVolume = Array.from(trades.values())
    .reduce((sum, t) => sum + BigInt(t.ethAmount), 0n);

  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bonding Curves | Automated Token Pricing</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem; }
    
    .hero {
      text-align: center;
      padding: 4rem 2rem;
      background: linear-gradient(180deg, rgba(63,185,80,0.15) 0%, transparent 100%);
      border-radius: 16px;
      margin-bottom: 3rem;
    }
    .hero h1 {
      font-size: 2.5rem;
      margin-bottom: 1rem;
      background: linear-gradient(90deg, #3fb950, #58a6ff);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero p { color: #8b949e; max-width: 600px; margin: 0 auto 2rem; }
    
    .badge {
      display: inline-block;
      background: #238636;
      color: white;
      padding: 0.25rem 0.75rem;
      border-radius: 20px;
      font-size: 0.8rem;
      margin-bottom: 1rem;
    }
    
    .stats {
      display: flex;
      justify-content: center;
      gap: 3rem;
      margin: 2rem 0;
      flex-wrap: wrap;
    }
    .stat { text-align: center; }
    .stat-value { font-size: 2rem; font-weight: bold; color: #3fb950; }
    .stat-label { color: #8b949e; font-size: 0.85rem; }
    
    .how-it-works {
      background: rgba(63,185,80,0.1);
      border: 1px solid rgba(63,185,80,0.3);
      border-radius: 12px;
      padding: 2rem;
      margin-bottom: 3rem;
    }
    .how-it-works h2 { margin-bottom: 1.5rem; color: #3fb950; }
    .steps {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 1.5rem;
    }
    .step { text-align: center; padding: 1rem; }
    .step-num {
      width: 40px;
      height: 40px;
      background: linear-gradient(135deg, #3fb950, #58a6ff);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: bold;
      margin: 0 auto 0.75rem;
    }
    .step h4 { margin-bottom: 0.5rem; font-size: 0.95rem; }
    .step p { font-size: 0.8rem; color: #8b949e; }
    
    .api-section {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 1.5rem;
    }
    .endpoint {
      display: flex;
      gap: 1rem;
      padding: 0.5rem 0;
      border-bottom: 1px solid #30363d;
      font-family: monospace;
      font-size: 0.85rem;
    }
    .endpoint:last-child { border-bottom: none; }
    .method { width: 50px; }
    .method.get { color: #58a6ff; }
    .method.post { color: #3fb950; }
    
    footer {
      text-align: center;
      padding: 2rem;
      color: #8b949e;
      border-top: 1px solid #30363d;
    }
    footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">🟢 LIVE ON BASE</div>
      <h1>📈 Bonding Curves</h1>
      <p>Create tokens with automated pricing. Price increases as supply grows. Buy low, sell high (or not).</p>
      
      <div class="stats">
        <div class="stat">
          <div class="stat-value">${allCurves.length}</div>
          <div class="stat-label">Tokens</div>
        </div>
        <div class="stat">
          <div class="stat-value">${formatETH(totalVolume)}</div>
          <div class="stat-label">Total Volume</div>
        </div>
        <div class="stat">
          <div class="stat-value">${totalTrades}</div>
          <div class="stat-label">Trades</div>
        </div>
      </div>
    </div>

    <div class="how-it-works">
      <h2>How It Works</h2>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h4>Create Token</h4>
          <p>Set name, symbol, base price & slope</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h4>Buy Tokens</h4>
          <p>Price increases with each buy</p>
        </div>
        <div class="step">
          <div class="step-num">3</div>
          <h4>Sell Tokens</h4>
          <p>Price decreases with each sell</p>
        </div>
        <div class="step">
          <div class="step-num">4</div>
          <h4>5% Fee</h4>
          <p>Small fee on all trades</p>
        </div>
      </div>
    </div>

    <div class="api-section">
      <h2 style="margin-bottom: 1rem;">🔌 API</h2>
      <div class="endpoint"><span class="method post">POST</span><span>/curves</span><span style="margin-left:auto;color:#8b949e">Create token</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/curves</span><span style="margin-left:auto;color:#8b949e">List tokens</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/curves/:id/quote/buy?amount=</span><span style="margin-left:auto;color:#8b949e">Buy quote</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/curves/:id/quote/sell?amount=</span><span style="margin-left:auto;color:#8b949e">Sell quote</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/curves/:id/buy</span><span style="margin-left:auto;color:#8b949e">Buy tokens</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/curves/:id/sell</span><span style="margin-left:auto;color:#8b949e">Sell tokens</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/balances/:address</span><span style="margin-left:auto;color:#8b949e">Get holdings</span></div>
    </div>
  </div>

  <footer>
    <p>5% fee on trades | Treasury: <a href="https://basescan.org/address/${TREASURY_ADDRESS}">${TREASURY_ADDRESS.slice(0, 6)}...${TREASURY_ADDRESS.slice(-4)}</a></p>
  </footer>
</body>
</html>
  `);
});

const PORT = process.env.PORT || 3011;
app.listen(PORT, () => console.log(`Bonding Curves running on :${PORT}`));
module.exports = app;
