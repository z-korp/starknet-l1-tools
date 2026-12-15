"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { SpqClient, RpcError, TX_FORMAT, isHash, idleAccount, type Account, type Hex, type NetworkInfo, type Tip } from "@zkorp/spq-client";
import { newMnemonic, checkMnemonic, deriveSeed, sealVault, openVault, WrongPassword, type VaultFile } from "@zkorp/spq-wallet-core";
import type { TransferPreview } from "@zkorp/spq-wallet-core/signer";
import { Signer } from "@/lib/signer";

const RPC_URL = process.env.NEXT_PUBLIC_SPQ_RPC_URL ?? "http://127.0.0.1:9545/v0";
const INDEXER_URL = process.env.NEXT_PUBLIC_INDEXER_URL ?? "http://127.0.0.1:8787";
const EXPLORER_URL = process.env.NEXT_PUBLIC_EXPLORER_URL ?? "http://localhost:3000";
const VAULT_KEY = "zkorp-wallet:vault:v1";
const AUTO_LOCK_MS = 15 * 60_000;
/** Reorgs are frequent on this chain: a transfer is shown as settled from this depth. */
const SAFE_DEPTH = 6;
// The gateway caps a faucet payment, fees included, at 10^9 (deploy/compose.yml): leave room for the fee.
const FAUCET_AMOUNT = "900000000";
/** Funded accounts the faucet pays from, one transaction each per block. */
const FAUCET_PAYERS = 8;

const node = new SpqClient(RPC_URL);
const fmt = (a: string | bigint) => String(a).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

function loadVault(): VaultFile | null {
  try {
    const s = localStorage.getItem(VAULT_KEY);
    return s ? (JSON.parse(s) as VaultFile) : null;
  } catch {
    return null;
  }
}

type Sent = { hash: Hex; to: string; amount: string; status: string; depth?: number; height?: number };

export function Wallet() {
  const [net, setNet] = useState<NetworkInfo | null>(null);
  const [netError, setNetError] = useState<string>();
  const [vault, setVault] = useState<VaultFile | null | undefined>(undefined);
  const [address, setAddress] = useState<Hex | null>(null);
  const signer = useRef<Signer | null>(null);

  useEffect(() => {
    setVault(loadVault());
    node.network().then((n) => {
      if (n.tx_format === TX_FORMAT) setNet(n);
      else setNetError(`this node takes "${n.tx_format}" transactions, and this wallet signs "${TX_FORMAT}" ones`);
    }, (e) => setNetError(`node unreachable (${RPC_URL}): ${e.message}`));
  }, []);

  const lock = useCallback(() => {
    signer.current?.close();
    signer.current = null;
    setAddress(null);
  }, []);

  // Auto-lock after inactivity.
  useEffect(() => {
    if (!address) return;
    let timer = setTimeout(lock, AUTO_LOCK_MS);
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(lock, AUTO_LOCK_MS);
    };
    window.addEventListener("pointerdown", bump);
    window.addEventListener("keydown", bump);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump);
    };
  }, [address, lock]);

  /** Derives this network's key from the phrase and hands only the seed to the worker. */
  const unlockWith = async (mnemonic: string) => {
    if (!net) throw new Error("unknown network");
    const seed = await deriveSeed(mnemonic, { genesisHash: net.genesis_hash, scheme: net.scheme, index: 0 });
    const s = new Signer();
    const { address } = await s.call<{ address: Hex }>({ op: "load", scheme: net.scheme, seed });
    signer.current = s;
    setAddress(address);
  };

  return (
    <>
      <div className="devnet-banner" role="alert">DEVNET ONLY — no real funds. Do not put anything of value in this wallet.</div>
      <header className="top">
        <div className="bar">
          <span className="brand">zKorp Wallet · Starknet L1</span>
          <span className="network">
            {net ? <>network <b>{net.network_id}</b> · {net.scheme} · genesis <span className="mono">{short(net.genesis_hash)}</span></> : netError ?? "connecting…"}
          </span>
          {address && <button className="secondary" onClick={lock}>Lock</button>}
        </div>
      </header>
      <main>
        {netError && <section className="card error">{netError}</section>}
        {net && !net.funded_accounts && (
          <section className="card error">This node does not look like a devnet (no funded accounts): this wallet only works on a devnet.</section>
        )}
        {net && !!net.funded_accounts && vault === null && <Onboard onDone={async (file, m) => { localStorage.setItem(VAULT_KEY, JSON.stringify(file)); setVault(file); await unlockWith(m); }} />}
        {net && !!net.funded_accounts && vault && !address && (
          <Unlock vault={vault} onOpen={unlockWith} onForget={() => { localStorage.removeItem(VAULT_KEY); setVault(null); }} />
        )}
        {net && address && signer.current && <Account net={net} address={address} signer={signer.current} />}
      </main>
    </>
  );
}

function Onboard({ onDone }: { onDone: (file: VaultFile, mnemonic: string) => Promise<void> }) {
  const [mode, setMode] = useState<"create" | "import">("create");
  const [phrase, setPhrase] = useState("");
  const [saved, setSaved] = useState(false);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  useEffect(() => setPhrase(mode === "create" ? newMnemonic() : ""), [mode]);

  const submit = async () => {
    setErr(undefined);
    const m = checkMnemonic(phrase);
    if (m instanceof Error) return setErr(m.message);
    if (pw !== pw2) return setErr("the passwords differ");
    setBusy(true);
    try {
      await onDone(await sealVault(m, pw), m);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <section className="card narrow">
      <div className="tabs">
        <button className={mode === "create" ? "" : "secondary"} onClick={() => setMode("create")}>Create a wallet</button>
        <button className={mode === "import" ? "" : "secondary"} onClick={() => setMode("import")}>Import 24 words</button>
      </div>
      {mode === "create" ? (
        <>
          <p>Write these 24 words down, in order. They are the only backup of your devnet accounts. They are not a standard BIP-39 phrase: they work in this devnet wallet only.</p>
          <ol className="words">{phrase.split(" ").map((w, i) => <li key={i}>{w}</li>)}</ol>
          <label><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have written the phrase down</label>
        </>
      ) : (
        <label>24-word devnet phrase from this wallet. Never type a real wallet's recovery phrase here.<textarea rows={4} value={phrase} onChange={(e) => setPhrase(e.target.value)} spellCheck={false} autoComplete="off" /></label>
      )}
      <label>Password (at least 10 characters)<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></label>
      <label>Confirm<input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" /></label>
      {err && <p className="error">{err}</p>}
      <button disabled={busy || (mode === "create" && !saved)} onClick={submit}>{busy ? "Encrypting…" : "Create the vault"}</button>
      <p className="note">The phrase is encrypted (AES-256-GCM, key derived from the password by PBKDF2-SHA-256, 600,000 iterations) and kept in this browser only.</p>
    </section>
  );
}

function Unlock({ vault, onOpen, onForget }: { vault: VaultFile; onOpen: (m: string) => Promise<void>; onForget: () => void }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(undefined);
    try {
      await onOpen(await openVault(vault, pw));
    } catch (e) {
      setErr(e instanceof WrongPassword ? "wrong password" : e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  };
  return (
    <form className="card narrow" onSubmit={submit}>
      <h2>Wallet locked</h2>
      <label>Password<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus autoComplete="current-password" /></label>
      {err && <p className="error">{err}</p>}
      <button disabled={busy}>{busy ? "Unlocking…" : "Unlock"}</button>
      <p className="note">
        Lost the password? Only the 24-word phrase can recover the accounts.{" "}
        <a href="#" onClick={(e) => { e.preventDefault(); if (confirm("Erase the vault from this browser? Without the phrase, the accounts are lost.")) onForget(); }}>Erase this wallet</a>
      </p>
    </form>
  );
}

function Account({ net, address, signer }: { net: NetworkInfo; address: Hex; signer: Signer }) {
  const [acc, setAcc] = useState<Account>();
  const [tip, setTip] = useState<Tip>();
  const [history, setHistory] = useState<any[] | null>(null);
  const [sent, setSent] = useState<Sent[]>([]);
  const [faucetMsg, setFaucetMsg] = useState<string>();

  const refresh = useCallback(async () => {
    const [a, t] = await Promise.all([node.account(address), node.tip()]).catch(() => [undefined, undefined]);
    if (a) setAcc(a);
    if (t) setTip(t);
    fetch(`${INDEXER_URL}/api/account/${address}?limit=20`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setHistory(j?.history ?? []), () => setHistory(null));
  }, [address]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 3000);
    return () => clearInterval(id);
  }, [refresh]);

  // Follow every sent transfer until it is deep enough.
  useEffect(() => {
    const open = sent.filter((s) => !(s.status === "included" && (s.depth ?? 0) >= SAFE_DEPTH));
    if (!open.length) return;
    const id = setInterval(async () => {
      const updates = await Promise.all(open.map((s) => node.transactionStatus(s.hash).catch(() => null)));
      setSent((list) =>
        list.map((s) => {
          const u = updates[open.findIndex((o) => o.hash === s.hash)];
          if (!u) return s;
          return { ...s, status: u.status, depth: "depth" in u ? u.depth : undefined, height: "height" in u ? u.height : undefined };
        }),
      );
    }, 2000);
    return () => clearInterval(id);
  }, [sent]);

  const faucet = async () => {
    setFaucetMsg("signing…");
    try {
      // An account pays one transaction per block: pay from the first of the last few funded
      // accounts with nothing in the pool, so that visitors in the same block do not collide.
      // Those of odd index have a guardian and a delay, and the watchtowers are left to alerts.
      const last = Number(process.env.NEXT_PUBLIC_FAUCET_INDEX ?? (net.funded_accounts - 1));
      const { watchtowers } = net.delay_params;
      const even = Array.from({ length: FAUCET_PAYERS + watchtowers.length }, (_, i) => last - (last % 2) - 2 * i).filter((i) => i >= 0);
      const all = await Promise.all(even.map(async (index) => ({ index, address: await signer.call<Hex>({ op: "faucetAddress", net, index }) })));
      const payers = all.filter((p) => !watchtowers.includes(p.address)).slice(0, FAUCET_PAYERS);
      const [t, payer] = await Promise.all([node.tip(), idleAccount(node, payers.map((p) => p.address))]);
      if (!payer) return setFaucetMsg("The faucet is busy until the next block: try again in about a minute.");
      const signed = await signer.call<{ hash: Hex; raw: Hex }>({
        op: "faucet", net, index: payers.find((p) => p.address === payer.address)!.index,
        request: { network: net.network_id, nonce: payer.nonce, price: String(BigInt(t.next_base_price) * 2n), priority: "1", transfers: [{ recipient: address, amount: FAUCET_AMOUNT }] },
      });
      await node.submitTransaction(signed.raw);
      setSent((l) => [{ hash: signed.hash, to: address, amount: FAUCET_AMOUNT, status: "pool" }, ...l]);
      setFaucetMsg(`${fmt(FAUCET_AMOUNT)} requested from the devnet faucet`);
    } catch (e) {
      if (e instanceof RpcError && e.codeName === "RATE_LIMITED") {
        const wait = e.retryAfterSecs === undefined ? "later" : `in about ${Math.max(1, Math.round(e.retryAfterSecs / 60))} minute(s)`;
        return setFaucetMsg(`Faucet limit reached: it pays each visitor once in a while, to keep funds for everyone. Try again ${wait}.`);
      }
      setFaucetMsg(e instanceof RpcError ? `refused: ${e.codeName ?? e.message}` : String(e));
    }
  };

  return (
    <>
      <section className="card">
        <div className="row">
          <div>
            <div className="note">Account 0 on network {net.network_id}</div>
            <div className="mono addr">{address} <button className="link" onClick={() => navigator.clipboard.writeText(address)}>copy</button></div>
          </div>
          <a href={`${EXPLORER_URL}/account/${address}`} target="_blank" rel="noreferrer">View in the explorer ↗</a>
        </div>
        <div className="balance">{acc ? fmt(acc.balance) : "…"} <span className="unit">base units</span></div>
        <div className="note">
          nonce {acc?.nonce ?? "…"} · height {acc?.tip.height ?? "…"}
          {acc?.pool_tx && <> · pending: <span className="mono">{short(acc.pool_tx)}</span></>}
        </div>
        <p><button className="secondary" onClick={faucet}>Get funds from the devnet faucet</button> <span className="note">{faucetMsg}</span></p>
      </section>
      <div className="grid2">
        <Send net={net} address={address} signer={signer} acc={acc} tip={tip} onSent={(s) => setSent((l) => [s, ...l])} />
        <section className="card">
          <h2>Sent transactions</h2>
          {sent.length === 0 ? <p className="note">Nothing sent since unlocking.</p> : (
            <table><tbody>{sent.map((s) => (
              <tr key={s.hash}>
                <td><a className="mono" href={`${EXPLORER_URL}/tx/${s.hash}`} target="_blank" rel="noreferrer">{short(s.hash)}</a></td>
                <td className="num">{fmt(s.amount)}</td>
                <td><StatusPill s={s} /></td>
              </tr>
            ))}</tbody></table>
          )}
          <p className="note">An included transaction can be taken out by a reorg; it counts as settled from {SAFE_DEPTH} blocks deep.</p>
        </section>
      </div>
      <section className="card">
        <h2>History</h2>
        {history === null ? <p className="error">Indexer unreachable ({INDEXER_URL}): the node API has no account history.</p>
          : history.length === 0 ? <p className="note">No indexed transaction for this account.</p> : (
          <table>
            <thead><tr><th>Block</th><th>Transaction</th><th></th><th>Counterparty</th><th className="num">Amount</th><th className="num">Fee</th></tr></thead>
            <tbody>{history.map((h) => (
              <tr key={`${h.hash}-${h.direction}`}>
                <td><a href={`${EXPLORER_URL}/block/${h.height}`} target="_blank" rel="noreferrer">{h.height}</a></td>
                <td><a className="mono" href={`${EXPLORER_URL}/tx/${h.hash}`} target="_blank" rel="noreferrer">{short(h.hash)}</a></td>
                <td>
                  {h.direction === "sent" ? <span className="pill warn">sent</span> : <span className="pill ok">received</span>}
                  {h.delayed && h.delayed !== "released" && <> <span className={h.delayed === "dropped" ? "pill bad" : "pill warn"}>{h.delayed}</span></>}
                </td>
                <td className="mono">{h.direction === "sent" ? `${h.transfer_count} recipient(s)` : short(h.counterparty)}</td>
                <td className="num">{h.direction === "sent" ? "−" : "+"}{fmt(h.amount)}</td>
                <td className="num">{h.fee_burned === null || h.fee_burned === undefined ? "" : fmt(BigInt(h.fee_burned) + BigInt(h.fee_priority))}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <div className="grid2">
        <section className="card"><h2>Delayed transfers</h2><p className="note">This wallet&apos;s accounts have no transfer delay: what they send is paid in its block. A transfer from another account may wait; it is received once released.</p></section>
        <section className="card"><h2>Guardian and watchtowers</h2><p className="note">None: a single-key account (1-of-1). This wallet does not change an account&apos;s config yet.</p></section>
      </div>
    </>
  );
}

function StatusPill({ s }: { s: Sent }) {
  if (s.status === "included" && (s.depth ?? 0) >= SAFE_DEPTH) return <span className="pill ok">settled · block {s.height}</span>;
  if (s.status === "included") return <span className="pill warn">included · depth {s.depth}/{SAFE_DEPTH}</span>;
  if (s.status === "pool") return <span className="pill warn">in the pool</span>;
  if (s.status === "waiting") return <span className="pill warn">waiting</span>;
  return <span className="pill bad">unknown to the node (reorg or dropped)</span>;
}

function Send({ net, address, signer, acc, tip, onSent }: { net: NetworkInfo; address: Hex; signer: Signer; acc?: Account; tip?: Tip; onSent: (s: Sent) => void }) {
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [priority, setPriority] = useState("1");
  const [pv, setPv] = useState<TransferPreview>();
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);

  const request = () => {
    const recipient = to.trim().toLowerCase();
    if (!isHash(recipient)) throw new Error("address: 0x and 64 hex digits");
    if (recipient === address) throw new Error("that is your own address");
    if (!/^[1-9]\d*$/.test(amount.trim())) throw new Error("amount: a positive whole number of base units");
    if (!/^\d+$/.test(priority.trim())) throw new Error("priority: a whole number");
    if (!acc || !tip) throw new Error("account not read yet");
    const price = BigInt(tip.next_base_price) * 2n + BigInt(priority);
    return { recipient: recipient as Hex, req: { network: net.network_id, nonce: acc.nonce, price: String(price), priority: priority.trim(), transfers: [{ recipient, amount: amount.trim() }] } };
  };

  const doPreview = async () => {
    setErr(undefined);
    setPv(undefined);
    try {
      const { recipient, req } = request();
      const exists = (await node.account(recipient)).exists;
      setPv(await signer.call({ op: "preview", request: req, newRecipients: exists ? [] : [recipient], basePrice: tip!.next_base_price, balance: acc!.balance }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const send = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const { req } = request();
      const signed = await signer.call<{ hash: Hex; raw: Hex }>({ op: "sign", request: req });
      const r = await node.submitTransaction(signed.raw);
      onSent({ hash: r.hash, to: req.transfers[0].recipient, amount: req.transfers[0].amount, status: r.status });
      setPv(undefined);
      setAmount("");
    } catch (e) {
      setErr(e instanceof RpcError ? `refused by the node: ${e.codeName ?? e.message}` : e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  };

  return (
    <section className="card">
      <h2>Send</h2>
      <label>Recipient<input value={to} onChange={(e) => { setTo(e.target.value); setPv(undefined); }} placeholder="0x…" spellCheck={false} /></label>
      <label>Amount (base units)<input value={amount} onChange={(e) => { setAmount(e.target.value); setPv(undefined); }} inputMode="numeric" /></label>
      <label>Priority per unit of gas (to the producer)<input value={priority} onChange={(e) => { setPriority(e.target.value); setPv(undefined); }} inputMode="numeric" /></label>
      {!pv ? <button onClick={doPreview} disabled={!acc}>Preview fees</button> : (
        <>
          <dl className="kv">
            <dt>Gas</dt><dd>{fmt(String(pv.gas))}{pv.declarationGas !== null && <span className="note"> of which {fmt(String(pv.declarationGas))} to declare the account, in its first transaction only</span>}</dd>
            <dt>Current base price</dt><dd>{fmt(tip?.next_base_price ?? "")}</dd>
            <dt>Fee at the base price</dt><dd>{pv.feeAtBasePrice ? fmt(pv.feeAtBasePrice) : "—"} <span className="note">of which burned {pv.burnedAtBasePrice ? fmt(pv.burnedAtBasePrice) : "—"}, to the producer {pv.tipAtBasePrice ? fmt(pv.tipAtBasePrice) : "—"}</span></dd>
            <dt>Maximum fee</dt><dd>{fmt(pv.maxFee)}</dd>
            <dt>Balance after</dt><dd>{pv.balanceAfter ? fmt(pv.balanceAfter) : <span className="error">insufficient balance</span>}</dd>
          </dl>
          <p><button onClick={send} disabled={busy || !pv.balanceAfter}>{busy ? "Signing (≈ ¼ s)…" : "Sign and send"}</button> <button className="secondary" onClick={() => setPv(undefined)}>Edit</button></p>
        </>
      )}
      {err && <p className="error">{err}</p>}
    </section>
  );
}
