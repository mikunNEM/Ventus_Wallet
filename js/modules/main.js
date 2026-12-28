
// モザイク情報キャッシュ（Promiseを格納して並行呼び出しの重複リクエストを防ぐ）
// null = 404確認済み / Promise = 取得中or完了
const _mosaicInfoCache = new Map();

async function getMosaicInfoCached(mosaicIdHex) {
    // null = 404確認済み → すぐエラー
    if (_mosaicInfoCache.get(mosaicIdHex) === null) {
        throw new Error(`mosaic ${mosaicIdHex} not found (cached 404)`);
    }
    // Promise が既にある → 同じ結果を待つ（並行リクエストを1本に束ねる）
    if (_mosaicInfoCache.has(mosaicIdHex)) {
        return _mosaicInfoCache.get(mosaicIdHex);
    }
    // 初回: Promise を即座にキャッシュしてから実行
    const promise = (async () => {
        const moInfo = await getMosaicInfo(mosaicIdHex);
        const names = (await getMosaicsNames([mosaicIdHex]).catch(() => null))?.[0]?.names ?? [];
        return { moInfo, names };
    })();
    _mosaicInfoCache.set(mosaicIdHex, promise);
    try {
        return await promise;
    } catch (e) {
        _mosaicInfoCache.set(mosaicIdHex, null); // 404等はnullキャッシュ
        throw e;
    }
}

// 複数のモザイク情報と名前を、2回のリクエストでまとめてキャッシュに入れる（1つずつ取ると回数制限にかかりやすい）
async function primeMosaicCache(mosaicIds) {
    const ids = [...new Set(mosaicIds)].filter(id => id && !_mosaicInfoCache.has(id));
    if (ids.length === 0) return;
    // 回数制限で拒否されたときは1秒で解けるので、少し待って1回だけやり直す
    const retry = (request) => request().catch(async () => {
        await new Promise(r => setTimeout(r, 1100));
        return request();
    });
    const batch = Promise.all([
        retry(() => getMosaics(ids)),
        retry(() => getMosaicsNames(ids)).catch(() => []),
    ])
        .then(([infos, names]) => ({
            infos: new Map(infos.map(e => [e.mosaic.id, e.mosaic])),
            names: new Map((names ?? []).map(e => [e.mosaicId, e.names ?? []])),
        }));
    for (const id of ids) {
        const entry = batch.then(({ infos, names }) => {
            if (!infos.has(id)) throw new Error(`mosaic ${id} not found`);
            return { moInfo: infos.get(id), names: names.get(id) ?? [] };
        });
        entry.catch(() => {}); // 使う側で処理する
        _mosaicInfoCache.set(id, entry);
    }
    try {
        const { infos } = await batch;
        for (const id of ids) if (!infos.has(id)) _mosaicInfoCache.set(id, null);
    } catch (e) {
        console.warn('[primeMosaicCache] 一括取得に失敗。個別に取得します:', e.message);
        for (const id of ids) _mosaicInfoCache.delete(id);
    }
}

// モザイクは別名（ネームスペースID）のまま記録されることがある。IDの最上位ビットが立っていれば別名
const XYM_ALIAS_ID = 'E74B99BA41F4AFEE'; // symbol.xym
const isMosaicAlias = (id) => /^[89A-F][0-9A-F]{15}$/i.test(id ?? '');
const _mosaicAliasCache = new Map(); // ブロック高 → その時点の対応表（別名 → モザイクID）のPromise

// 別名は後から付け替えられるので、いまの対応先ではなく、そのブロックの記録から引く
function getMosaicAliases(height) {
    if (!_mosaicAliasCache.has(height)) {
        const promise = searchMosaicResolutionStatements({ height, pageSize: 100 })
            .then(res => new Map(res.data.flatMap(({ statement }) => {
                // 同じブロックの中で付け替えられた別名は、どちらの時点か決められないので使わない
                const ids = new Set(statement.resolutionEntries.map(e => e.resolved));
                return ids.size === 1 ? [[statement.unresolved, ...ids]] : [];
            })));
        promise.catch(() => _mosaicAliasCache.delete(height)); // 失敗したら次回取り直す
        _mosaicAliasCache.set(height, promise);
    }
    return _mosaicAliasCache.get(height);
}

// 取引に含まれるモザイクの別名を、実際のモザイクIDに置き換える。引けなかったものは別名のまま残す
async function resolveMosaicAliases(mosaics, height) {
    await Promise.all((mosaics ?? []).filter(m => isMosaicAlias(m.id)).map(async m => {
        if (m.id.toUpperCase() === XYM_ALIAS_ID) { m.id = XYM_ID; return; }
        try { m.id = (await getMosaicAliases(height)).get(m.id) ?? m.id; }
        catch (e) { console.warn('[resolveMosaicAliases]', m.id, e.message); }
    }));
}

const innerMosaics = (tx) => (tx?.transaction?.transactions ?? []).flatMap(inner => inner.transaction?.mosaics ?? []);

// モザイクのサムネイルは急がないので、残高・送金フォーム・履歴の表示が終わるまで待つ
let releaseThumbs;
const thumbsGate = new Promise(r => { releaseThumbs = r; });
const _thumbUrlCache = new Map(); // モザイクID → サムネイルURLのPromise
/**
 * main.js - Ventus ウォレット メインエントリポイント (Symbol SDK v3)
 *
 * v2: require('symbol-sdk') + RepositoryFactoryHttp + rxjs
 * v3: import('symbol-sdk@CDN') + fetch API + async/await
 */

import {
    loadSDK, initNetwork, publicKeyToAddress,
    sdkCore, sdkSymbol, facade,
    NODE, epochAdjustment, networkType, XYM_ID, EXPLORER, GRACE_BLOCK,
    TOTAL_CHAIN_IMPORTANCE,
} from './config.js';

import {
    fetchJson, hexToAddress,
    getAccountInfo, getMultisigAccountInfo, getMsigGraph,
    getMosaicInfo, getMosaicsNames, getMosaics, searchMosaics,
    getNamespacesNames, searchNamespaces,
    searchConfirmedTransactions, searchUnconfirmedTransactions, searchPartialTransactions,
    getConfirmedTransaction, getTransactionsByIds, announceTransaction,
    searchMetadata, searchMosaicResolutionStatements,
    getChainInfo, getBlockByHeight,
    symbolTimestampToDate, formatDate,
} from './symbolApi.js';

import {
    signAndAnnounce,
    signOnly,
    buildTransferTx, buildEmbeddedTransferTx,
    buildAggregateCompleteTx, buildAggregateBondedTx,
    buildHashLockTx,
    buildAccountMetadataEmbeddedTx, buildMosaicMetadataEmbeddedTx, buildNamespaceMetadataEmbeddedTx,
    buildMosaicDefinitionEmbeddedTxs,
    buildMosaicSupplyChangeTx, buildMosaicRevocationTx, buildMosaicRevocationEmbeddedTx,
    buildRootNamespaceTx, buildSubNamespaceTx,
    buildAddressAliasTx, buildMosaicAliasTx,
    buildMultisigModificationEmbeddedTx,
} from './transactions.js';

import { nftdrive, comsaNFT, comsaNCFT, ukraineNFT, nftCacheGet, nftCacheSet } from './nft.js';
import { setupKeyStone, watchKeyStoneAccount } from './keystone.js';

// ─────────────────────────────────────────────────────────────────────────────
// ユーティリティ（v2から移植、SDK非依存）
// ─────────────────────────────────────────────────────────────────────────────

function byteLengthUTF8(s) {
    return new TextEncoder().encode(s).length;
}

function paddingDate0(num) {
    return (num < 10) ? '0' + num : '' + num;
}

// 入力された数量を、可分性に合わせた最小単位の整数にする
// 可分性より細かい小数は、丸めると入力と違う数量になるのでエラーにする（例: 可分性0のモザイクに1.5）
function toAtomicAmount(raw, divisibility, label = '') {
    let text = String(raw).normalize('NFKC').trim() || '0';
    // 「1E+05」のような指数表記（表計算ソフトのCSVなど）は普通の数字に直す
    if (/e/i.test(text) && Number.isFinite(Number(text))) {
        text = Number(text).toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
    }
    const match = /^(\d*)\.?(\d*)$/.exec(text);
    if (!match || text === '.') throw new Error(`${label}数量「${raw}」は0以上の数字で入力してください。`);
    const decimals = match[2].replace(/0+$/, '');
    if (decimals.length > divisibility) {
        throw new Error(`${label}数量「${raw}」は指定できません。` + (divisibility > 0
            ? `このモザイクの小数は${divisibility}桁までです。`
            : 'このモザイクは小数を使えません。'));
    }
    return BigInt((match[1] || '0') + decimals.padEnd(divisibility, '0'));
}

function dispTimeStamp(timeStampMs, epoch) {
    const d = new Date(timeStampMs + epoch * 1000);
    return d.getFullYear() % 100
        + '-' + paddingDate0(d.getMonth() + 1)
        + '-' + paddingDate0(d.getDate())
        + ' ' + paddingDate0(d.getHours())
        + ':' + paddingDate0(d.getMinutes());
}

function dispAmount(amount, divisibility) {
    const strNum = amount.toString();
    if (divisibility > 0) {
        if (amount < Math.pow(10, divisibility)) {
            return '0.' + strNum.padStart(divisibility, '0');
        }
        const r = strNum.slice(-divisibility);
        const l = strNum.slice(0, strNum.length - divisibility);
        return comma3(l) + '.' + r;
    }
    return comma3(strNum);
}


// 外部から来た文字列（取引メッセージ・外部API）をHTMLに埋め込むためのエスケープ
function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// ノードから来たIDやハッシュは、使う前に形式を確かめる
const isMosaicIdHex = value => typeof value === 'string' && /^[0-9A-Fa-f]{16}$/.test(value);
const isTxHash      = value => typeof value === 'string' && /^[0-9A-Fa-f]{64}$/.test(value);
// 画像URLは http(s) の絶対URLだけを許可する。それ以外は空文字
function safeImageUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
    } catch { return ''; }
}

// null安全なHTML設定ヘルパー
function setHTML(id, html) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
}
function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}
function comma3(str) {
    return str.replace(/(\d)(?=(\d\d\d)+(?!\d))/g, '$1,');
}

function Onclick_Copy(el, copyText) {
    navigator.clipboard.writeText(copyText);
    const existing = el.nextElementSibling;
    if (existing && existing.classList.contains('copied-msg')) existing.remove();
    const msg = document.createElement('span');
    msg.className = 'copied-msg';
    msg.textContent = 'Copied!';
    msg.style.cssText = 'color:green; font-weight:bold; font-size:13px; margin-left:6px;';
    el.insertAdjacentElement('afterend', msg);
    setTimeout(() => msg.remove(), 1500);
}

// v2 の Onclick_Decryption と同等（setEncryptedMessage + requestSignDecription）
async function Onclick_Decryption(senderPubKey, encryptedHex) {
    try {
        window.SSS.setEncryptedMessage(encryptedHex, senderPubKey);
        const decrypted = await window.SSS.requestSignDecription();
        Swal.fire({
            html: `復号化メッセージ<br>< Decrypted Message ><br><br>
                   <p style="font-size: 24px;"><font color="blue">${escapeHtml(decrypted)}</font></p>`
        });
    } catch (e) {
        console.error('[Onclick_Decryption] error:', e);
        Swal.fire({ title: '復号失敗', text: e?.message ?? String(e), icon: 'error' });
    }
}

function transaction_info(url) {
    window.open(url);
}

function getTransactionType(type) {
    const types = {
        16705: 'AGGREGATE_COMPLETE',              // 0x4141
        16961: 'AGGREGATE_BONDED',               // 0x4241
        16724: 'TRANSFER',                        // 0x4154
        16718: 'NAMESPACE_REGISTRATION',          // 0x414E
        16974: 'ADDRESS_ALIAS',                   // 0x424E
        17230: 'MOSAIC_ALIAS',                    // 0x434E
        16717: 'MOSAIC_DEFINITION',               // 0x414D
        16973: 'MOSAIC_SUPPLY_CHANGE',            // 0x424D
        17229: 'MOSAIC_SUPPLY_REVOCATION',        // 0x434D
        16725: 'MULTISIG_ACCOUNT_MODIFICATION',   // 0x4155
        16712: 'HASH_LOCK',                       // 0x4148
        16720: 'SECRET_LOCK',                     // 0x4150
        16976: 'SECRET_PROOF',                    // 0x4250
        16708: 'ACCOUNT_ADDRESS_RESTRICTION',     // 0x4144
        17232: 'ACCOUNT_MOSAIC_RESTRICTION',      // 0x4350
        17220: 'ACCOUNT_OPERATION_RESTRICTION',   // 0x4344
        16721: 'MOSAIC_GLOBAL_RESTRICTION',       // 0x4151
        16728: 'MOSAIC_ADDRESS_RESTRICTION',      // 0x4158
        16716: 'ACCOUNT_KEY_LINK',                // 0x414C
        16963: 'VRF_KEY_LINK',                    // 0x4243
        16972: 'NODE_KEY_LINK',                   // 0x424C
        16707: 'ACCOUNT_METADATA',                // 0x4143
        16964: 'MOSAIC_METADATA',                 // 0x4244 ✅（旧マッピングではACCOUNT_MOSAIC_RESTRICTIONと誤記）
        17219: 'NAMESPACE_METADATA',              // 0x4343
    };
    return types[type] || `TYPE_${type}`;
}



// ─────────────────────────────────────────────────────────────────────────────
// ノード取得（v2の getActiveNode と同等）
// ─────────────────────────────────────────────────────────────────────────────

async function getAvailableNode() {
    // SSS の activeAddress 先頭文字で mainnet(N) / testnet(T) を判定
    const activeAddr = window.SSS?.activeAddress ?? '';
    const isTestnet = activeAddr.charAt(0) === 'T';

    const NODEWATCH_URL = isTestnet
        ? 'https://nodewatch.symbol.tools/testnet/api/symbol/nodes/peer?only_ssl=true&limit=10&order=random'
        : 'https://nodewatch.symbol.tools/api/symbol/nodes/peer?only_ssl=true&limit=10&order=random';

    const res = await fetch(NODEWATCH_URL);
    const nodes = await res.json();

    // 🇯🇵 日本ノード優先
    let pool = nodes.filter(n =>
        n.geoLocation?.country === 'Japan' &&
        n.isHealthy
    );

    // 無ければ全体から健全なものを選ぶ
    if (!pool.length) {
        pool = nodes.filter(n => n.isHealthy);
    }

    // ブロック高が最大のノードを選択
    pool.sort((a, b) => b.height - a.height);

    if (!pool.length) {
        Swal.fire('Active Node Error!!', '使用可能なノードが見つかりませんでした。');
        return undefined;
    }

    // /node/health を同時に確認し、最初に正常と答えたノード（＝いちばん速いノード）を使う
    const checkHealth = async (candidate) => {
        const nodeUrl = new URL(candidate.endpoint).origin;
        const healthRes = await fetch(`${nodeUrl}/node/health`, { signal: AbortSignal.timeout(5000) });
        const health = await healthRes.json();
        if (health.status?.apiNode !== 'up' || health.status?.db !== 'up') throw new Error(`unhealthy: ${nodeUrl}`);
        return nodeUrl;
    };
    // ブロック高が最大から3ブロック以内のノードを先に試す。全滅したら残りを試す
    const synced = pool.filter(n => n.height >= pool[0].height - 3);
    const others = nodes.filter(n => n.isHealthy && !synced.includes(n));
    for (const group of [synced, others]) {
        try {
            const nodeUrl = await Promise.any(group.map(checkHealth));
            console.log('[getAvailableNode] selected:', nodeUrl);
            return nodeUrl;
        } catch (e) {
            console.warn('[getAvailableNode] 正常なノードなし:', e.errors?.map(x => x.message));
        }
    }

    Swal.fire('Active Node Error!!', '使用可能なノードが見つかりませんでした。');
    return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// WebSocket リスナー（v3方式: 直接 WebSocket を使用）
// ─────────────────────────────────────────────────────────────────────────────

let wsConnection = null;
let wsUid = null;

function connectWebSocket(activeAddress, onConfirmed, onUnconfirmed, onPartialAdded) {
    if (wsConnection) wsConnection.close();

    const wsEndpoint = NODE.replace('https', 'wss').replace('http', 'ws') + '/ws';
    const ws = new WebSocket(wsEndpoint);
    wsConnection = ws;

    ws.onopen = () => {
        console.log('[WS] connected');
    };

    ws.onmessage = async (event) => {
        const msg = JSON.parse(event.data);

        // 初回接続でUIDを受け取る
        if (msg.uid) {
            wsUid = msg.uid;
            console.log('[WS] uid=', wsUid);

            // サブスクリプション登録
            ws.send(JSON.stringify({ uid: wsUid, subscribe: 'block' }));
            ws.send(JSON.stringify({ uid: wsUid, subscribe: `confirmedAdded/${activeAddress}` }));
            ws.send(JSON.stringify({ uid: wsUid, subscribe: `unconfirmedAdded/${activeAddress}` }));
            ws.send(JSON.stringify({ uid: wsUid, subscribe: `partialAdded/${activeAddress}` }));
            ws.send(JSON.stringify({ uid: wsUid, subscribe: `partialRemoved/${activeAddress}` }));
            return;
        }

        // トピック別処理
        const topic = msg.topic;
        if (!topic) return;

        if (topic === 'block') {
            // ブロック生成: 切断防止のみ（ログなし）
        } else if (topic.startsWith('confirmedAdded/')) {
            console.log('[WS] confirmed:', msg.data);
            if (onConfirmed) onConfirmed(msg.data);
        } else if (topic.startsWith('unconfirmedAdded/')) {
            console.log('[WS] unconfirmed:', msg.data);
            if (onUnconfirmed) onUnconfirmed(msg.data);
        } else if (topic.startsWith('partialAdded/')) {
            console.log('[WS] partial (multisig sign request):', msg.data);
            if (onPartialAdded) onPartialAdded(msg.data);
        } else if (topic.startsWith('partialRemoved/')) {
            console.error('[WS] ❌ partialRemoved! TX が Partial プールから除去されました（ノードに拒否）:', msg.data);
            // 拒否理由を /transactionStatus で照会
            const removedHash = msg.data?.meta?.hash;
            if (removedHash) {
                try {
                    const statusRes = await fetch(new URL(`/transactionStatus/${removedHash}`, NODE));
                    const statusJson = await statusRes.json().catch(() => ({}));
                    console.error('[WS] partialRemoved 拒否理由:', JSON.stringify(statusJson));
                } catch (e) {
                    console.error('[WS] transactionStatus 取得失敗:', e.message);
                }
            }
        }
    };

    ws.onerror = (e) => console.error('[WS] error', e);
    ws.onclose = () => console.log('[WS] closed');

    return ws;
}

// ─────────────────────────────────────────────────────────────────────────────
// マルチシグ署名リクエスト処理
// ─────────────────────────────────────────────────────────────────────────────

/**
 * REST API の JSON レスポンスから AggregateBonded TX の payload hex を再構築する
 * 遠隔の連署者が SSS で cosign するために必要
 */
function reconstructBondedPayload(txJson) {
    const t = txJson.transaction;

    // hex アドレス(48文字) → base32 文字列に変換するヘルパー
    const toBase32 = a => a.length === 48
        ? new sdkSymbol.Address(sdkCore.utils.hexToUint8(a)).toString()
        : a; // 既に base32 ならそのまま

    // ── embedded TX を既存ビルド関数で再構築 ────────────────────────────────
    const embeddedTxs = (t.transactions ?? []).map(item => {
        const inner = item.transaction;
        const signerHex = inner.signerPublicKey;
        const typeNum   = inner.type;

        // MULTISIG_ACCOUNT_MODIFICATION (0x4155)
        if (typeNum === 0x4155) {
            const adds = (inner.addressAdditions ?? []).map(toBase32);
            const dels = (inner.addressDeletions  ?? []).map(toBase32);
            return buildMultisigModificationEmbeddedTx(
                inner.minApprovalDelta, inner.minRemovalDelta, adds, dels, signerHex
            );
        }
        // TRANSFER (0x4154 / 0x4254)
        if (typeNum === 0x4154 || typeNum === 0x4254) {
            const recip    = toBase32(inner.recipientAddress);
            const mosaicId = inner.mosaics?.[0]?.id ?? '0000000000000000';
            const amount   = inner.mosaics?.[0]?.amount ?? '0';
            const msgHex   = inner.message ?? '00';
            const msgBytes = sdkCore.utils.hexToUint8(msgHex);
            return buildEmbeddedTransferTx(recip, mosaicId, BigInt(amount), msgBytes, signerHex);
        }
        throw new Error(`未対応の embedded TX タイプ: 0x${typeNum.toString(16)}`);
    });

    // ── AggregateBonded TX を組み立て ─────────────────────────────────────
    const cosigCount = (t.cosignatures ?? []).length;
    const txsHash  = facade.constructor.hashEmbeddedTransactions(embeddedTxs);
    const aggrDesc = new sdkSymbol.descriptors.AggregateBondedTransactionV3Descriptor(txsHash, embeddedTxs);
    const DEADLINE_48H = 60 * 60 * 48;
    const tx = facade.createTransactionFromTypedDescriptor(aggrDesc, t.signerPublicKey, 100, DEADLINE_48H, cosigCount);

    // ── Symbol TX バイナリ直接パッチで fee/deadline/signature を元の値に合わせる ──
    // SDK セッターを使うと tx.size がNaNになるため、serialize後にバイトを直接書き換える
    // Symbol AggregateBonded V3 のバイナリレイアウト:
    //   [0-3]   size (uint32_le)
    //   [4-7]   reserved
    //   [8-71]  signature (64 bytes)
    //   [72-103] signerPublicKey (32 bytes)
    //   [104-107] reserved
    //   [108]   version, [109] network, [110-111] type
    //   [112-119] fee (uint64_le)
    //   [120-127] deadline (uint64_le)
    //   [128-159] transactionsHash
    //   [160-163] payloadSize, [164-167] reserved
    //   [168+]  embedded transactions
    const rawBytes = tx.serialize();

    rawBytes.set(sdkCore.utils.hexToUint8(t.signature), 8);
    new DataView(rawBytes.buffer, rawBytes.byteOffset + 112, 8).setBigUint64(0, BigInt(t.maxFee), true);
    new DataView(rawBytes.buffer, rawBytes.byteOffset + 120, 8).setBigUint64(0, BigInt(t.deadline), true);

    return sdkCore.utils.uint8ToHex(rawBytes);
}

async function handlePartialTx(txData, activeAddress, xymMosaicIdHex) {
    const hash = txData.meta?.hash;
    if (!isTxHash(hash)) return;

    // 起案者（自分がTXに署名済み）の場合はダイアログ不要
    const txSignerPubKey = txData.transaction?.signerPublicKey;
    if (txSignerPubKey && txSignerPubKey === window.SSS?.activePublicKey) {
        console.log('[handlePartialTx] 起案者のため署名リクエストをスキップ:', hash);
        return;
    }

    const confirmed = await Swal.fire({
        title: '署名リクエスト',
        html: `<p>マルチシグトランザクションへの署名が要求されています。</p>
           <p style="word-break:break-all; font-size:12px;">Hash: ${escapeHtml(hash)}</p>`,
        showCancelButton: true,
        confirmButtonText: '署名する',
        cancelButtonText: 'キャンセル',
    });
    if (!confirmed.isConfirmed) return;

    try {
        // Bonded TX の詳細を REST から取得して payload を再構築
        const res = await fetch(new URL(`/transactions/partial/${hash}`, NODE));
        if (!res.ok) throw new Error(`Bonded TX 取得失敗: ${res.status}`);
        const txJson = await res.json();

        // REST JSON → Symbol SDK v3 オブジェクト → payload hex に再構築
        const payloadHex = reconstructBondedPayload(txJson);
        console.log('[cosign] reconstructed payload length:', payloadHex.length);

        // SSS に payload をセットして連署署名
        window.SSS.setTransactionByPayload(payloadHex);
        const cosig = await window.SSS.requestSignCosignatureTransaction();
        console.log('[cosign] cosig result:', cosig);

        const parentHash     = cosig?.parentHash ?? hash;
        const signature      = cosig?.signature;
        const signerPublicKey = cosig?.signerPublicKey;
        const version        = String(cosig?.version ?? 0); // Symbol REST が version を必要とする (uint64文字列)

        if (!signature || !signerPublicKey) {
            throw new Error('署名データが取得できませんでした');
        }

        const cosigRes = await fetch(new URL('/transactions/cosignature', NODE), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ parentHash, signature, signerPublicKey, version }),
        });
        const cosigJson = await cosigRes.json().catch(() => ({}));
        console.log('[cosign] status:', cosigRes.status, cosigJson);
        if (!cosigRes.ok) throw new Error(JSON.stringify(cosigJson));

        Swal.fire('署名完了！', '連署が送信されました。', 'success');
    } catch (e) {
        console.error('[cosign]', e);
        Swal.fire({ title: 'エラー', text: '署名に失敗しました: ' + (e?.message ?? String(e)), icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// アカウント情報の初期表示
// ─────────────────────────────────────────────────────────────────────────────

async function initAccountDisplay(accountData) {
    // window.SSS.activeAddress = 人間が読めるSymbolアドレス (NXXXXX...)
    // accountData.address      = REST APIが返すhex形式 (685C659E...) → 表示には使わない
    const addr = window.SSS.activeAddress;

    // アドレス表示
    setHTML('wallet-addr',
        `<div class="copy_container"> ${addr}<input type="image" src="src/copy.png" class="copy_bt" height="30px" id="${addr}" onclick="Onclick_Copy(this, this.id);" /></div>`);

    setHTML('aInfo-addr',
        `<div style="text-align: center;padding-top: 8px"><big><font color="green">${addr}</font></big></div>`);

    setHTML('aInfo-pubkey',
        `<div style="text-align: center;padding-top: 8px"><big><font color="green">${window.SSS.activePublicKey}</font></big></div>`);

    // エクスプローラーリンク
    setHTML('explorer',
        `<a href="${EXPLORER}/accounts/${addr}" target="_blank" rel="noopener noreferrer"> Symbol Explorer </a>`);

    // インポータンス
    let importance = Number(accountData.importance) / TOTAL_CHAIN_IMPORTANCE;
    if (importance > 0) { importance = Math.round(importance) / 1000000; }
    setHTML('importance',
        `<div style="text-align: center;padding-top: 8px"><big><font color="green">${importance} ％</font></big></div>`);

    // ファウセット（テストネットのみ）
    if (networkType === 152) {
        setHTML('faucet',
            `<a href="https://testnet.symbol.tools/?recipient=${addr}" target="_blank" rel="noopener noreferrer"> 🚰 Faucet🚰 </a>`);
    }
    if (networkType === 104) {
        setHTML('xembook',
            `<a href="https://xembook.github.io/xembook/?address=${addr}" target="_blank" rel="noopener noreferrer"> XEMBook </a>`);
    }

    // NFTDriveエクスプローラー
    setHTML('nftdrive_explorer',
        `<a href="https://nftdrive-ex.net/" target="_blank" rel="noopener noreferrer"> NFT-Drive Explorer </a>`);

    // XYM残高表示
    const xymMosaic = accountData.mosaics?.find(m => m.id.toUpperCase() === XYM_ID.toUpperCase());
    if (xymMosaic) {
        const [xymInt, xymFrac] = (Number(xymMosaic.amount) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 }).split('.');
        setHTML('wallet-xym',
            `<i><span class="xym-label">XYM Balance : </span><span class="xym-amount">${xymInt}${xymFrac ? `<span class="xym-frac">.${xymFrac}</span>` : ''}</span>　</i>`);
    }

    // ── モザイクセレクトボックス生成（Sendパネル）────────────────────────
    const mosaics = accountData.mosaics ?? [];
    if (mosaics.length === 0) return;

    // モザイクIDの一覧
    const mosaicIds = mosaics.map(m => m.id);

    // モザイク名を取得（NS名がある場合はNS名、なければhex ID）
    let nameMap = {}; // { id: name }
    await primeMosaicCache(mosaicIds);
    for (const id of mosaicIds) {
        // names[0] はオブジェクト {name:"..."}（または文字列）どちらも対応
        const entry = _mosaicInfoCache.has(id) ? await getMosaicInfoCached(id).catch(() => null) : null;
        const raw = entry?.names[0];
        const resolved = raw ? (typeof raw === 'object' ? raw.name : raw) : null;
        if (resolved) nameMap[id.toUpperCase()] = resolved;
    }

    // select_mosaic 配列を作る（symbol.xymを先頭に）
    const selectMosaics = mosaics.map(m => ({
        id: m.id,
        name: nameMap[m.id.toUpperCase()] ?? m.id,
        amount: Number(m.amount),
    })).sort((a, b) => {
        if (a.name.includes('symbol.xym')) return -1;
        if (b.name.includes('symbol.xym')) return 1;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

    // ── モザイクサムネイル取得ヘルパー ──────────────────────────────────────
    // IndexedDB キャッシュ優先: NFTDrive > COMSA > Ukraine > Mosaic Center
    const MOSAIC_CENTER_CACHE_PREFIX = 'mosaicCenter_';

    async function getMosaicThumbUrl(mosaicIdHex) {
        const id = mosaicIdHex.toUpperCase();
        if (XYM_ID && id === XYM_ID.toUpperCase()) return null;

        // ① キャッシュ確認
        const cached =
            await nftCacheGet(`nftdrive_${id}`) ??
            await nftCacheGet(`comsa10_${id}`) ??
            await nftCacheGet(`comsa11v2_${id}`) ??
            await nftCacheGet(`comsancft_${id}`) ??
            await nftCacheGet(`ukraine_${id}`) ??
            await nftCacheGet(`${MOSAIC_CENTER_CACHE_PREFIX}${id}`);
        if (cached) return cached;

        // ② バックグラウンドで順に試す（各関数は内部でキャッシュ保存する）
        try {
            const probe = document.createElement('div');
            await nftdrive(mosaicIdHex, probe);
            const v = await nftCacheGet(`nftdrive_${id}`);
            if (v) return v;
        } catch { }
        try {
            const probe = document.createElement('div');
            await comsaNFT(mosaicIdHex, probe);
            const v = (await nftCacheGet(`comsa10_${id}`)) ?? (await nftCacheGet(`comsa11v2_${id}`));
            if (v) return v;
        } catch { }
        try {
            const probe = document.createElement('div');
            await comsaNCFT(mosaicIdHex, probe);
            const v = await nftCacheGet(`comsancft_${id}`);
            if (v) return v;
        } catch { }
        try {
            const probe = document.createElement('div');
            await ukraineNFT(mosaicIdHex, probe);
            const v = await nftCacheGet(`ukraine_${id}`);
            if (v) return v;
        } catch { }
        // ③ Mosaic Center API
        try {
            const r = await fetch(`https://mosaic-center.net/db/api.php?mode=search&mosaicid=${mosaicIdHex}`);
            if (r.ok) {
                const data = await r.json();
                if (data && data[0] && data[0][7]) {
                    await nftCacheSet(`${MOSAIC_CENTER_CACHE_PREFIX}${id}`, data[0][7]);
                    return data[0][7];
                }
            }
        } catch { }
        return null;
    }

    // ── カスタムドロップダウンを生成する汎用ビルダー ──────────────────────
    //   隠し <select class="cssClass"> で値管理し、カスタムUIがそれを同期する
    //   サムネイルはバックグラウンドで非同期取得してリストに順次反映する
    //
    // @returns { sel, wrapper } — sel: 隠し select, wrapper: カスタムUI要素
    const buildCustomDropdown = (container, cssClass, list) => {
        if (!container) return { sel: null, wrapper: null };
        // 作り直しの前に選んでいたモザイク（承認後の画面更新で選択を変えないため）
        const prevValue = container.querySelector('select')?.value;
        // 既存要素をリセット
        container.innerHTML = '';

        // ── 隠し <select>（値管理・既存コードとの互換用） ──
        const sel = document.createElement('select');
        sel.classList.add(cssClass, 'cmd-hidden-select');
        for (const m of list) {
            const opt = document.createElement('option');
            opt.value = m.id;
            opt.textContent = m.name;
            sel.appendChild(opt);
        }
        if (list.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '--- 対象なし ---';
            sel.appendChild(opt);
        }
        container.appendChild(sel);

        if (list.length === 0) return { sel, wrapper: null };

        // ── カスタムUI ──
        const wrapper = document.createElement('div');
        wrapper.className = 'cmd-wrapper';

        // トリガー（現在選択項目の表示）
        const trigger = document.createElement('div');
        trigger.className = 'cmd-trigger';
        trigger.innerHTML = `
            <img class="cmd-trigger-thumb" />
            <span class="cmd-trigger-name">${escapeHtml(list[0]?.name)}</span>
            <span class="cmd-trigger-amount"></span>
            <span class="cmd-arrow">▾</span>`;
        wrapper.appendChild(trigger);

        const triggerThumb  = trigger.querySelector('.cmd-trigger-thumb');
        const triggerName   = trigger.querySelector('.cmd-trigger-name');
        const triggerAmount = trigger.querySelector('.cmd-trigger-amount');

        // ドロップダウンリスト
        const listEl = document.createElement('div');
        listEl.className = 'cmd-list';

        // 各項目
        const itemEls = list.map((m, idx) => {
            const item = document.createElement('div');
            item.className = 'cmd-item' + (idx === 0 ? ' selected' : '');
            item.dataset.value = m.id;

            const placeholder = document.createElement('div');
            placeholder.className = 'cmd-item-placeholder';
            placeholder.textContent = '🪙';

            const thumb = document.createElement('img');
            thumb.className = 'cmd-item-thumb';

            const text = document.createElement('span');
            text.className = 'cmd-item-text';
            text.textContent = m.name;

            const amountEl = document.createElement('span');
            amountEl.className = 'cmd-item-amount';

            item.appendChild(placeholder);
            item.appendChild(thumb);
            item.appendChild(text);
            item.appendChild(amountEl);
            listEl.appendChild(item);
            return { item, placeholder, thumb, amountEl };
        });

        wrapper.appendChild(listEl);
        container.appendChild(wrapper);

        // ── 開閉トグル ──
        let isOpen = false;
        const openList = () => {
            isOpen = true;
            trigger.classList.add('open');
            listEl.classList.add('open');
        };
        const closeList = () => {
            isOpen = false;
            trigger.classList.remove('open');
            listEl.classList.remove('open');
        };
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            isOpen ? closeList() : openList();
        });
        const onDocumentClick = () => {
            if (wrapper.isConnected) closeList();
            else document.removeEventListener('click', onDocumentClick); // 作り直し前の古いUI
        };
        document.addEventListener('click', onDocumentClick);

        // ── トリガーのサムネイル更新ヘルパー ──
        const setTriggerThumb = (url) => {
            if (url) {
                triggerThumb.src = url;
                triggerThumb.style.display = 'block';
            } else {
                triggerThumb.style.display = 'none';
            }
        };

        // ── 項目選択時の処理 ──
        const selectItem = (value, url) => {
            const idx = list.findIndex(m => m.id === value);
            itemEls.forEach(({ item }, i) => {
                item.classList.toggle('selected', i === idx);
            });
            triggerName.textContent = list[idx]?.name ?? value;
            triggerAmount.textContent = itemEls[idx]?.amountEl?.textContent ?? '';
            setTriggerThumb(url ?? null);
            sel.value = value;
            // change イベントを発火して既存の handleChange に繋ぐ
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            closeList();
        };

        itemEls.forEach(({ item, placeholder, thumb }, idx) => {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                const url = thumb.classList.contains('loaded') ? thumb.src : null;
                selectItem(list[idx].id, url);
            });
        });

        // ── サムネイルをバックグラウンドで非同期取得 ──
        const thumbCache = new Map(); // id → url
        (async () => {
            await thumbsGate;
            for (let i = 0; i < list.length; i++) {
                const m = list[i];
                try {
                    // 送金と一括送信の2つの選択欄で同じ画像を使う
                    if (!_thumbUrlCache.has(m.id)) _thumbUrlCache.set(m.id, getMosaicThumbUrl(m.id));
                    const url = await _thumbUrlCache.get(m.id);
                    if (url) {
                        thumbCache.set(m.id, url);
                        // リスト項目にサムネイル反映
                        const { placeholder, thumb } = itemEls[i];
                        thumb.src = url;
                        thumb.onload = () => {
                            thumb.classList.add('loaded');
                            placeholder.style.display = 'none';
                        };
                        // 現在選択中ならトリガーも更新
                        if (sel.value.toUpperCase() === m.id.toUpperCase()) {
                            setTriggerThumb(url);
                        }
                    }
                } catch { }
                // 並行リクエスト過多を防ぐため少し待つ
                await new Promise(r => setTimeout(r, 50));
            }
        })();

        // ── 保有量をバックグラウンドで非同期取得 ──
        (async () => {
            for (let i = 0; i < list.length; i++) {
                const m = list[i];
                try {
                    const rawMosaic = mosaics.find(x => x.id.toUpperCase() === m.id.toUpperCase());
                    if (!rawMosaic) continue;
                    const { moInfo } = await getMosaicInfoCached(m.id);
                    const div = moInfo.divisibility;
                    const dispAmt = (Number(rawMosaic.amount) / 10 ** div).toLocaleString(undefined, { maximumFractionDigits: 6 });
                    itemEls[i].amountEl.textContent = dispAmt;
                    if (sel.value.toUpperCase() === m.id.toUpperCase()) {
                        triggerAmount.textContent = dispAmt;
                    }
                } catch { }
            }
        })();

        // 外部から値・サムネイルを同期するメソッドを wrapper に追加
        wrapper._syncValue = (value) => {
            const idx = list.findIndex(m => m.id.toUpperCase() === value.toUpperCase());
            if (idx < 0) return;
            itemEls.forEach(({ item }, i) => item.classList.toggle('selected', i === idx));
            triggerName.textContent = list[idx].name;
            triggerAmount.textContent = itemEls[idx]?.amountEl?.textContent ?? '';
            setTriggerThumb(thumbCache.get(list[idx].id) ?? null);
        };
        wrapper._setAmount = (text) => { triggerAmount.textContent = text; };
        wrapper._setItemAmount = (mosaicId, text) => {
            const idx = list.findIndex(m => m.id.toUpperCase() === mosaicId.toUpperCase());
            if (idx < 0) return;
            itemEls[idx].amountEl.textContent = text;
            if (sel.value.toUpperCase() === mosaicId.toUpperCase()) triggerAmount.textContent = text;
        };

        if (prevValue && list.some(m => m.id === prevValue)) {
            sel.value = prevValue;
            wrapper._syncValue(prevValue);
        } else if (prevValue) {
            // 選んでいたモザイクがなくなった → 別のモザイクを同じ数量で送らないよう数量を消す
            for (const id of ['form-amount', 'form-amount2']) {
                const el = document.getElementById(id);
                if (el) el.value = '';
            }
        }

        return { sel, wrapper };
    };

    const { sel: sel1, wrapper: wr1 } = buildCustomDropdown(
        document.querySelector('.form-mosaic_ID'), 'select_m1', selectMosaics
    );
    const { sel: sel2, wrapper: wr2 } = buildCustomDropdown(
        document.querySelector('.mosaic_ID2'), 'select_m1', selectMosaics
    );

    // 同期ヘルパー：どちらかが変更されたらもう一方も合わせる
    const handleThumbChange = (value) => {
        if (wr1) wr1._syncValue(value);
        if (wr2) wr2._syncValue(value);
    };

    // ── 供給量変更・回収ダイアログ用：発行したモザイクを ownerAddress で取得 ──

    // ダイアログを開くまで使わないので、送金フォームの表示を待たせない
    (async () => {
    // accountData.mosaics は「保有」モザイクなので発行済みでも配布済みのものが漏れる。
    // /mosaics?ownerAddress= は「自分が作成した」モザイクの一覧なので正確。
    // このエンドポイントはレスポンスに flags を含むので getMosaicInfo 不要。
    const activeAddr = window.SSS?.activeAddress;
    let supplyMutableMosaics = [];
    let revokableMosaics     = [];
    if (activeAddr) {
        try {
            // Symbol mosaic flags: bit0=supplyMutable, bit1=transferable, bit2=restrictable, bit3=revokable
            const ownedRes = await fetchJson(new URL(
                `/mosaics?ownerAddress=${activeAddr}&pageSize=100&order=desc`, NODE
            ));
            const ownedList = (ownedRes.data ?? []).map(entry => {
                const m = entry.mosaic ?? entry;
                return { id: m.id ?? '', flags: Number(m.flags ?? 0) };
            }).filter(m => m.id);

            // ネームスペース名を一括取得
            const ownedIds = ownedList.map(m => m.id);
            let ownedNameMap = {};
            try {
                const ownedNames = await getMosaicsNames(ownedIds);
                for (const entry of (ownedNames ?? [])) {
                    const raw = entry.names?.[0];
                    const resolved = raw ? (typeof raw === 'object' ? raw.name : raw) : null;
                    if (resolved) ownedNameMap[entry.mosaicId.toUpperCase()] = resolved;
                }
            } catch { }

            const ownedMosaics = ownedList.map(m => ({
                id: m.id,
                name: ownedNameMap[m.id.toUpperCase()] ?? m.id,
                flags: m.flags,
            }));

            supplyMutableMosaics = ownedMosaics.filter(m => !!(m.flags & 1));
            revokableMosaics     = ownedMosaics.filter(m => !!(m.flags & 8));
        } catch (e) {
            console.warn('[initAccountDisplay] owned mosaics fetch failed:', e);
        }
    }
    if (activeAddr !== window.SSS?.activeAddress) return; // 待つ間にアカウントが切り替わった
    console.log('[initAccountDisplay] supplyMutable:', supplyMutableMosaics.map(m => m.name));
    console.log('[initAccountDisplay] revokable:', revokableMosaics.map(m => m.name));

    // 供給量変更・回収ダイアログ用セレクト（通常の <select> を使用）
    const buildSelect = (container, cssClass, list) => {
        if (!container) return null;
        const prevValue = container.querySelector('select')?.value;
        container.querySelectorAll('select').forEach(s => s.remove());
        const sel = document.createElement('select');
        sel.classList.add(cssClass);
        if (list.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '--- 対象なし ---';
            sel.appendChild(opt);
        }
        for (const m of list) {
            const opt = document.createElement('option');
            opt.value = m.id;
            opt.textContent = m.name;
            sel.appendChild(opt);
        }
        container.appendChild(sel);
        if (list.some(m => m.id === prevValue)) sel.value = prevValue;
        return sel;
    };
    const selSup = buildSelect(document.querySelector('.select_mosaic_sup'), 'select_sup', supplyMutableMosaics);
    // 回収ダイアログ用セレクト（revokable のみ）
    const selRev = buildSelect(document.querySelector('.revoke_select'), 'select_r', revokableMosaics);
    // セレクト変更時にリッチリストを自動更新
    if (selRev) selRev.addEventListener('change', () => { if (typeof window.holder_list === 'function') window.holder_list(); });
    })();

    // 保有量・期限切れを更新する関数
    const updateHoyu = async (mosaicIdHex) => {
        const m = mosaics.find(x => x.id.toUpperCase() === mosaicIdHex.toUpperCase());
        const hoyu = document.getElementById('hoyu-ryo');
        const hoyu_agg = document.getElementById('hoyu-ryo_agg');
        const kigen = document.getElementById('kigen-gire');
        const kigen_agg = document.getElementById('kigen-gire_agg');

        if (hoyu) hoyu.textContent = '';
        if (hoyu_agg) hoyu_agg.textContent = '';
        if (kigen) kigen.textContent = '';
        if (kigen_agg) kigen_agg.textContent = '';

        if (!m) return;
        try {
            const { moInfo } = await getMosaicInfoCached(mosaicIdHex);
            const div = moInfo.divisibility;
            const dispAmt = (Number(m.amount) / 10 ** div).toLocaleString(undefined, { maximumFractionDigits: 6 });
            // トリガー内に保有量を表示（#hoyu-ryo は使用しない）
            if (wr1?._setAmount) wr1._setAmount(dispAmt);
            if (wr2?._setAmount) wr2._setAmount(dispAmt);
            if (wr1?._setItemAmount) wr1._setItemAmount(mosaicIdHex, dispAmt);
            if (wr2?._setItemAmount) wr2._setItemAmount(mosaicIdHex, dispAmt);

            // 期限切れチェック (duration=0 は無期限)
            if (moInfo.duration !== '0' && Number(moInfo.duration) > 0) {
                const chain = await getChainInfo();
                const expire = Number(moInfo.startHeight) + Number(moInfo.duration);
                if (Number(chain.height) > expire) {
                    if (kigen) kigen.textContent = '有効期限が切れています　';
                    if (kigen_agg) kigen_agg.textContent = '有効期限が切れています　　　　　　';
                }
            }
        } catch { }
    };

    // 初期表示（選択中のモザイク。初回は先頭）
    if (selectMosaics.length > 0) await updateHoyu(sel1?.value || selectMosaics[0].id);

    // change イベント
    const handleChange = async (e) => {
        const val = e.target.value;
        // 全てのselect_m1を同期
        document.querySelectorAll('.select_m1').forEach(s => { s.value = val; });
        await updateHoyu(val);
        handleThumbChange(val); // サムネイル更新（非同期・ノンブロッキング）
    };
    if (sel1) sel1.addEventListener('change', handleChange);
    if (sel2) sel2.addEventListener('change', handleChange);
}

// ─────────────────────────────────────────────────────────────────────────────
// ハーベスト表示
// ─────────────────────────────────────────────────────────────────────────────

let harvestPageNumber = 0; // beneficiaryAddressクエリのページ番号

// ハーベスト履歴取得時のフォールバックノードリスト
const HARVEST_FALLBACK_NODES = {
    104: [  // mainnet
        'https://00.symbol-node.com:3001',
        'https://01.symbol-node.com:3001',
        'https://symbol-mikun.net:3001',
    ],
    152: [  // testnet
        'https://001.testnet.symboldev.network:3001',
        'https://sym-test-01.opening-line.jp:3001',
    ],
};

async function fetchHarvestStatements(nodeUrl, address, pageNum, pageSize) {
    return fetchJson(new URL(
        `/statements/block?targetAddress=${address}&pageNumber=${pageNum}&pageSize=${pageSize}&order=desc`,
        nodeUrl
    ));
}

async function getHarvests(pageSize, address) {
    harvestPageNumber++;

    // 接続中ノード → フォールバックノード の順に試みる
    const nodesToTry = [NODE, ...(HARVEST_FALLBACK_NODES[networkType] ?? [])];
    let res = null;
    let successNode = null;

    for (const nodeUrl of nodesToTry) {
        try {
            // 自分のアドレスが受益者のブロックをすべて取得
            // （自ノードへの委任時: 自分のハーベスト75% + ノード運営25% の両方をカバー）
            res = await fetchJson(new URL(
                `/blocks?beneficiaryAddress=${address}&pageNumber=${harvestPageNumber}&pageSize=${pageSize}&order=desc`,
                nodeUrl
            ));
            successNode = nodeUrl;
            break;
        } catch (e) {
            console.warn(`[getHarvests] 失敗 (${nodeUrl}):`, e.message);
        }
    }

    if (!res) {
        console.warn('[getHarvests] 全ノードで取得失敗');
        return;
    }

    const blocks = (res.data ?? []).map(item => item.block);

    // 各ブロックのレシートを並行取得
    const receiptPromises = blocks.map(block =>
        fetchJson(new URL(
            `/statements/transaction?height=${block.height}`,
            successNode ?? NODE
        )).catch(() => null)
    );
    const receiptsResults = await Promise.all(receiptPromises);

    if (address !== window.SSS?.activeAddress) return; // 待つ間にアカウントが切り替わった

    // 表示：type=8515(HarvestFee) かつ自アドレス宛の合計
    for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        const stmts = receiptsResults[i];
        let harvestAmount = 0n;
        for (const stmt of (stmts?.data ?? [])) {
            const s = stmt.statement ?? stmt;
            for (const r of (s.receipts ?? [])) {
                if (r.type === 8515) {
                    const ta = r.targetAddress ?? '';
                    if ((ta.length === 48 ? hexToAddress(ta) : ta) === address) {
                        harvestAmount += BigInt(r.amount ?? 0);
                    }
                }
            }
        }
        showHarvestBlockRow(block.height, block.timestamp, harvestAmount.toString());
    }

    // さらに読み込むボタンの表示制御
    if (blocks.length < pageSize) {
        document.getElementById('harvests_footer')?.style.setProperty('display', 'none');
    }
}



function showReceiptInfo(tag, height, receipt, cnt) {
    const cntStr = cnt === 0 ? '' : cnt;
    const table = document.getElementById(tag);
    if (!table) return;
    const row = document.createElement('tr');
    row.innerHTML = `<td id="${tag}_date${escapeHtml(height)}${escapeHtml(receipt.type)}${cntStr}"></td>`
        + `<td style="font-size:84%;">${escapeHtml(receipt.type)}</td>`
        + `<td class="text-right">${escapeHtml(dispAmount(receipt.amount, 6))}</td>`;
    table.appendChild(row);

    // 日時を非同期で取得して埋める
    getBlockByHeight(height).then(block => {
        const el = document.getElementById(`${tag}_date${height}${receipt.type}${cntStr}`);
        if (el) el.textContent = dispTimeStamp(Number(block.timestamp), epochAdjustment);
    });
}

/**
 * ハーベストブロック1行を harvest テーブルに追加（blocks API用）
 * ブロックデータに timestamp が含まれるため getBlockByHeight 不要
 */
function showHarvestBlockRow(height, timestamp, totalFeeStr) {
    const table = document.getElementById('harvest');
    if (!table) return;
    const row = document.createElement('tr');
    const fee  = Number(totalFeeStr ?? 0);
    row.innerHTML =
        `<td>${dispTimeStamp(Number(timestamp), epochAdjustment)}</td>`
        + `<td style="font-size:84%;"><a target="_blank" href="${EXPLORER}/blocks/${escapeHtml(height)}">${escapeHtml(height)}</a></td>`
        + `<td class="text-right">${dispAmount(String(fee), 6)} XYM</td>`;
    table.appendChild(row);
}

// ─────────────────────────────────────────────────────────────────────────────
// 委任ハーベスト ステータス表示
// ─────────────────────────────────────────────────────────────────────────────

async function loadHarvestStatus(address) {
    const statusEl = document.getElementById('hv_status');
    const nodeEl   = document.getElementById('hv_node');
    if (!statusEl && !nodeEl) return;

    try {
        const accountInfo = await getAccountInfo(address);
        const supplKeys = accountInfo?.supplementalPublicKeys ?? {};
        const linked = supplKeys.linked?.publicKey;  // リモートキー（harvester 識別子）
        const vrf    = supplKeys.vrf?.publicKey;
        const node   = supplKeys.node?.publicKey;    // NodeKeyLink（ノード識別子）

        if (!linked || !vrf || !node) {
            if (statusEl) statusEl.innerHTML = `<span style="color:#aaa;">⚫ 未設定</span>`;
            if (nodeEl)   nodeEl.innerHTML   = '';
            return;
        }

        // ① nodewatch でホスト名を解決
        // メインネット: /api/symbol/... (prefixなし)
        // テストネット: /testnet/api/symbol/...
        let host = null;
        try {
            const prefix  = networkType === 104 ? '' : 'testnet/';
            const watchRes = await fetch(
                `https://nodewatch.symbol.tools/${prefix}api/symbol/nodes/peer`
            );
            const watchData = await watchRes.json();
            // レスポンスは配列直接。各ノードは endpoint(URL形式) と publicKey フィールドを持つ
            const nodes = Array.isArray(watchData) ? watchData : (watchData.data ?? []);
            const match = nodes.find(n =>
                (n.publicKey ?? n.nodePublicKey ?? '').toLowerCase() === node.toLowerCase()
            );
            if (match?.endpoint) {
                host = new URL(match.endpoint).hostname;
            }
        } catch { /* フォールバック */ }

        if (nodeEl) {
            nodeEl.innerHTML = host
                ? `委任ノード: <b>${escapeHtml(host)}</b>`
                : `委任ノード公開鍵: <code>${escapeHtml(node.slice(0, 16))}…</code>`;
        }

        // ② 委任先ノードに直接アクセスして /node/unlockedaccount を確認
        if (statusEl) {
            if (!host) {
                // ホストが特定できない場合は確認不可（現在ノードで誤チェックしない）
                statusEl.innerHTML = `<span style="color:#aaa;">❓ 確認不可</span>` +
                    `<span style="color:#aaa;font-size:80%;"> (委任設定あり・ノード未特定)</span>`;
            } else {
                statusEl.innerHTML = `<span style="color:#aaa;">🔄 ハーベスト状態確認中…</span>`;
                try {
                    const targetNode = `https://${host}:3001`;
                    console.log('[loadHarvestStatus] checking:', targetNode, 'linked:', linked);
                    const unlockedRes = await fetch(
                        new URL('/node/unlockedaccount', targetNode),
                        { signal: AbortSignal.timeout(6000) }
                    );
                    const unlockedData = await unlockedRes.json();
                    console.log('[loadHarvestStatus] unlockedData:', unlockedData);

                    // unlockedAccounts にリモートキー（linked key）が含まれているか確認
                    // 大文字小文字無視で比較（REST APIのレスポンス形式の違いに対応）
                    const accounts = unlockedData.unlockedAccounts   // 複数形（標準）
                        ?? unlockedData.unlockedAccount              // 単数形（一部ノード）
                        ?? [];
                    const linkedLower = linked.toLowerCase();
                    console.log('[loadHarvestStatus] accounts count:', accounts.length, 'linkedLower:', linkedLower);
                    const isHarvesting = Array.isArray(accounts)
                        && accounts.some(k => k.toLowerCase() === linkedLower);
                    console.log('[loadHarvestStatus] isHarvesting:', isHarvesting);

                    statusEl.innerHTML = isHarvesting
                        ? `<span style="color:#4caf50;font-weight:bold;">🟢 有効</span>`
                        : `<span style="color:#f44336;font-weight:bold;">🔴 無効</span>`;
                } catch (e) {
                    // ノードへのアクセス失敗（CORS 含む）
                    console.warn('[loadHarvestStatus] fetch failed:', e.message);
                    statusEl.innerHTML = `<span style="color:#f44336;font-weight:bold;">🔴 無効</span>`;
                }
            }
        }
    } catch (e) {
        console.warn('[loadHarvestStatus]', e.message);
    }
}


// ─────────────────────────────────────────────────────────────────────────────
// Tx History 表示（v3: fetch APIベース）
// ─────────────────────────────────────────────────────────────────────────────

// ── モザイク情報インメモリキャッシュ（同一セッション内で重複API呼び出しを防ぐ）──
// 上部の getMosaicInfoCached を使用（重複宣言なし）

// ── NFT画像をmosaic-center.netから取得してcontainerに追加するヘルパー ──
async function _fetchNftImage(mosaicIdHex, container) {
    if (!isMosaicIdHex(mosaicIdHex)) return;
    // XYMはスキップ
    if (mosaicIdHex.toUpperCase() === '6BED913FA20223F8' || mosaicIdHex.toUpperCase() === '72C0212E67A08BCE') return;
    if (XYM_ID && mosaicIdHex.toUpperCase() === XYM_ID.toUpperCase()) return;

    // 事前存在確認: 404ならNFT試行を全てスキップ（nftdrive等の無駄な呼び出しを防ぐ）
    try { await getMosaicInfoCached(mosaicIdHex); } catch { return; }

    let found = false;

    // ① Mosaic Center でサムネ確認
    try {
        const r = await fetch(`https://mosaic-center.net/db/api.php?mode=search&mosaicid=${mosaicIdHex}`);
        if (r.ok) {
            const data = await r.json();
            if (data && data[0] && data[0][7]) {
                const wrap = document.createElement('div');
                wrap.style.cssText = 'text-align:center;margin-top:10px;';
                wrap.innerHTML = `<a class="btn-style-link" href="https://mosaic-center.net/" target="_blank">Mosaic Center</a><br><br><a href="https://symbol.fyi/mosaics/${mosaicIdHex}" target="_blank" style="display:inline-block;width:200px;"><img class="mosaic_img" src="${escapeHtml(safeImageUrl(data[0][7]))}" width="200"></a>`;
                container.appendChild(wrap);
                found = true;
            }
        }
    } catch { }

    if (found) return;

    // ② nft.js の各デコーダを順に試す
    const nftArea = document.createElement('div');
    nftArea.style.cssText = 'text-align:center;margin-top:10px;';
    container.appendChild(nftArea);

    try { await nftdrive(mosaicIdHex, nftArea); if (nftArea.children.length) return; } catch { }
    try { await comsaNFT(mosaicIdHex, nftArea); if (nftArea.children.length) return; } catch { }
    try { await comsaNCFT(mosaicIdHex, nftArea); if (nftArea.children.length) return; } catch { }
    try { await ukraineNFT(mosaicIdHex, nftArea); if (nftArea.children.length) return; } catch { }

    // どれもヒットしなければ nftArea を削除
    if (!nftArea.children.length) nftArea.remove();
}

// ── メッセージHexをデコードして {type, text} を返す ──
function _decodeMsgPayload(msgPayload) {
    let msgType = 0, msgHex = '';
    if (typeof msgPayload === 'object' && msgPayload) {
        msgType = msgPayload.type ?? 0;
        msgHex  = msgPayload.payload ?? '';
    } else if (typeof msgPayload === 'string' && msgPayload.length >= 2) {
        msgType = parseInt(msgPayload.slice(0, 2), 16);
        msgHex  = msgPayload.slice(2);
    }
    let text = '';
    if (msgHex) {
        // 0xFE = 委任ハーベスト(PersistentDelegationRequest)バイナリ → FE+hex表示
        if (msgType === 0xFE) {
            text = `[HEX] FE${msgHex.toUpperCase()}`;
        } else {
            try {
                const bytes = new Uint8Array(msgHex.match(/.{1,2}/g).map(b => parseInt(b, 16)));
                const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                // 制御文字（タブ・改行以外）が含まれる場合はhex表示
                const hasBinary = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(decoded);
                text = hasBinary ? `[HEX] ${msgHex.toUpperCase()}` : decoded;
            } catch {
                // UTF-8デコード失敗 → hex表示
                text = `[HEX] ${msgHex.toUpperCase()}`;
            }
        }
    }
    // [ENC] workaround 検出: "[ENC]<hexPayload>" 形式の平文は暗号化メッセージとして扱う
    if (msgType === 0 && text.startsWith('[ENC]')) {
        msgType = 1;
        msgHex = text.slice(5);  // "[ENC]" の後の hex
        text = '';
    }
    return { msgType, msgHex, text };
}

// 小数を使えないモザイクだけの転送を、NFTの転送とみなす。情報を取れないときは隠さずに出す
async function isNftTransfer(mosaics) {
    if (!mosaics?.length) return false;
    const infos = await Promise.all(mosaics.map(m => getMosaicInfoCached(m.id).catch(() => null)));
    return infos.every(info => info?.moInfo.divisibility === 0);
}

// ── スマホ用の短いカード（PCでは style.css で隠す） ──────────────────
const TX_SUMMARY = { // 種別 → [アイコン, 表示名]
    16705: ['fa-layer-group', 'アグリゲート'],
    16961: ['fa-layer-group', 'アグリゲート（ボンデッド）'],
    16718: ['fa-tag', 'ネームスペース登録'],
    16974: ['fa-tag', 'アドレスの別名設定'],
    17230: ['fa-tag', 'モザイクの別名設定'],
    16717: ['fa-cube', 'モザイク作成'],
    16973: ['fa-cube', 'モザイク供給量の変更'],
    17229: ['fa-cube', 'モザイク回収'],
    16725: ['fa-users', 'マルチシグの変更'],
    16712: ['fa-lock', 'ハッシュロック'],
    16716: ['fa-link', 'キーリンク'],
    16963: ['fa-link', 'VRFキーリンク'],
    16972: ['fa-link', 'ノードキーリンク'],
    16707: ['fa-file-alt', 'アカウントのメタデータ'],
    16964: ['fa-file-alt', 'モザイクのメタデータ'],
    17219: ['fa-file-alt', 'ネームスペースのメタデータ'],
};

const shortAddress = (addr) => addr.length > 16 ? `${addr.slice(0, 8)}…${addr.slice(-6)}` : addr;

function createTxSummary({ txType, isSender, from, to, time, hash }) {
    const isTransfer = txType === 16724;
    const [icon, title] = isTransfer
        ? (isSender ? ['💸', '送信'] : ['💰', '受取'])
        : (TX_SUMMARY[txType] ?? ['fa-file-alt', getTransactionType(txType)]);
    const el = document.createElement('div');
    el.className = `txh-sum ${isTransfer ? (isSender ? 'is-out' : 'is-in') : ''}`;
    el.innerHTML = `
        <span class="txh-sum-icon" aria-hidden="true">${isTransfer ? icon : `<i class="fas ${icon}"></i>`}</span>
        <div class="txh-sum-row"><span class="txh-sum-title">${escapeHtml(title)}</span><span class="txh-sum-amounts"></span></div>
        <div class="txh-sum-row"><button type="button" class="txh-sum-addr"></button><button type="button" class="txh-sum-info">${escapeHtml(time)}<b>詳細 ›</b></button></div>`;
    const addrBtn = el.querySelector('.txh-sum-addr');
    addrBtn.textContent = shortAddress(isTransfer && isSender ? to : from);
    addrBtn.onclick = () => showAddresses(isTransfer ? [['送信元', from], ['宛先', to]] : [['アドレス', from]]);
    el.querySelector('.txh-sum-info').onclick = () => transaction_info(`${EXPLORER}/transactions/${hash}`);
    return el;
}

// アドレスの全文を出す
function showAddresses(rows) {
    const box = document.createElement('div');
    for (const [label, addr] of rows) {
        const row = document.createElement('div');
        row.className = 'addr-full';
        row.innerHTML = '<div class="addr-full-label"></div><div class="addr-full-text"></div><button type="button">コピー</button>';
        row.children[0].textContent = label;
        row.children[1].textContent = addr;
        const btn = row.children[2];
        btn.onclick = async () => {
            try { await navigator.clipboard.writeText(addr); btn.textContent = 'コピーしました'; }
            catch { btn.textContent = 'コピーできませんでした'; }
            setTimeout(() => { btn.textContent = 'コピー'; }, 1500);
        };
        box.appendChild(row);
    }
    Swal.fire({ html: box, confirmButtonText: '閉じる', confirmButtonColor: '#8a1fd6' });
}

// アグリゲートの中のアドレスも、スマホでは押すと全文を出す
document.getElementById('wallet-transactions')?.addEventListener('click', (e) => {
    const addr = e.target.closest('[data-addr]')?.dataset.addr;
    const mobileCss = document.querySelector('link[href*="mobile.css"]');
    if (addr && mobileCss && window.matchMedia(mobileCss.media).matches) showAddresses([['アドレス', addr]]);
});

let txRenderId = 0; // 表示中に次の表示が始まったら、古い方を止める

const TX_PAGE_SIZE = 15;
const TX_PAGE_MAX = 50; // 上部の Page で選べる最後のページ

// 履歴の下にある「新しい／古い」ボタンの状態を、表示したページに合わせる
function updateTxPager(pageNumber, count) {
    const pager = document.getElementById('tx-pager');
    if (!pager) return;
    pager.hidden = pageNumber === 1 && count === 0;
    document.getElementById('tx-newer').disabled = pageNumber <= 1;
    document.getElementById('tx-older').disabled = count < TX_PAGE_SIZE || pageNumber >= TX_PAGE_MAX;
    document.getElementById('tx-page-label').textContent = count === 0 ? 'これより古い取引はありません' : `${pageNumber}ページ`;
}

async function moveTxPage(step) {
    const select = document.getElementById('page_num1');
    const addr = window.SSS?.activeAddress;
    const from = Number(select.value), to = from + step;
    if (!addr || to < 1 || to > TX_PAGE_MAX) return;
    const buttons = ['tx-newer', 'tx-older'].map(id => document.getElementById(id));
    const wasDisabled = buttons.map(b => b.disabled);
    const list = document.getElementById('wallet-transactions');
    buttons.forEach(b => { b.disabled = true; });
    select.value = to;
    list.classList.add('loading');
    document.querySelector('.tx-card').scrollIntoView({ block: 'start' });
    try {
        await showTransactions(addr, to);
    } catch (e) {
        console.error('[moveTxPage]', e);
        if (Number(select.value) === to) {
            select.value = from;
            buttons.forEach((b, i) => { b.disabled = wasDisabled[i]; });
        }
        showNotice('⚠️ 取引履歴を読み込めませんでした');
    } finally {
        list.classList.remove('loading');
    }
}

document.getElementById('tx-newer')?.addEventListener('click', () => moveTxPage(-1));
document.getElementById('tx-older')?.addEventListener('click', () => moveTxPage(1));

async function showTransactions(activeAddress, pageNumber) {
    const dom_txInfo = document.getElementById('wallet-transactions');
    if (!dom_txInfo) return;
    const renderId = ++txRenderId;

    const params = new URLSearchParams({
        address: activeAddress,
        pageSize: TX_PAGE_SIZE,
        pageNumber,
        order: 'desc',
        embedded: 'false',
    });

    const res = await fetchJson(new URL(`/transactions/confirmed?${params}`, NODE));
    if (!res || !res.data || renderId !== txRenderId) return;

    // カードに必要な情報を先にまとめて取る（1件ずつ順番に取ると、件数分だけ待つことになる）
    const aggregates = res.data.filter(({ transaction: t }) => t.type === 16705 || t.type === 16961);
    const fullTxs = new Map(); // ハッシュ → 内部Txを含む詳細
    const loadFullTxs = async () => {
        if (aggregates.length === 0) return;
        try {
            const fulls = await getTransactionsByIds(aggregates.map(a => a.id));
            await Promise.all(fulls.map(full => resolveMosaicAliases(innerMosaics(full), full.meta.height)));
            for (const full of fulls) fullTxs.set(full.meta.hash, full);
        } catch (e) { console.warn('[showTransactions] 一括取得に失敗。個別に取得します:', e.message); }
    };
    const transfers = res.data.filter(({ transaction: t }) => t.type === 16724);
    const loadMosaics = async () => {
        await Promise.all(transfers.map(({ transaction: t, meta }) => resolveMosaicAliases(t.mosaics, meta.height)));
        await primeMosaicCache(transfers.flatMap(({ transaction: t }) => (t.mosaics ?? []).map(m => m.id)));
    };
    await Promise.all([loadFullTxs(), loadMosaics()]);
    if (renderId !== txRenderId) return;
    dom_txInfo.innerHTML = '';
    dom_txInfo.classList.remove('loading');
    updateTxPager(pageNumber, res.data.length);
    const imageJobs = []; // NFT画像は時間がかかるので、カードを全部出してから取る

    const seenHashes = new Set();
    const seenSelfTransfers = new Set(); // COMSA等: 自己送信の同一NFT重複排除
    let lastDay = '';
    for (const item of res.data) {
        const tx   = item.transaction;
        const meta = item.meta;
        const txType = tx.type;
        const hash   = meta?.hash ?? tx.hash ?? '';

        if (hash && seenHashes.has(hash)) continue;
        if (hash) seenHashes.add(hash);

        // 日時
        const tsMs  = Number(meta?.timestamp ?? 0);
        const txDate = new Date((epochAdjustment * 1000) + tsMs);
        const pad = n => String(n).padStart(2, '0');
        const ymdhms = `${txDate.getFullYear()}-${pad(txDate.getMonth()+1)}-${pad(txDate.getDate())} ${pad(txDate.getHours())}:${pad(txDate.getMinutes())}:${pad(txDate.getSeconds())}`;

        // 送信者アドレス
        const _signerRaw = tx.signerAddress ?? tx.signerPublicKey ?? '';
        const signerAddr = (_signerRaw.length === 64) ? publicKeyToAddress(_signerRaw) : hexToAddress(_signerRaw);
        const isSender   = signerAddr === activeAddress;

        // COMSA等: FROM=TO の自己送信で同一NFTは1件のみ表示。XYMなどの送金やメッセージだけの取引は全件出す
        if (txType === 16724) {
            const recipientAddr = hexToAddress(tx.recipientAddress ?? '');
            if (signerAddr && signerAddr === recipientAddr && await isNftTransfer(tx.mosaics)) {
                const mosaicKey = (tx.mosaics ?? []).map(m => m.id).sort().join(',');
                const contentKey = `${signerAddr}|${mosaicKey}`;
                if (seenSelfTransfers.has(contentKey)) continue;
                seenSelfTransfers.add(contentKey);
            }
        }

        // ── カード ────────────────────────────────────────────
        const card = document.createElement('div');
        card.className = 'txh-card';

        // 左ボーダー色
        if      (txType === 16724) card.style.borderLeftColor = isSender ? '#e05080' : '#20c060';
        else if (txType === 16705 || txType === 16961) card.style.borderLeftColor = '#b8860b';

        // ── スマホ用の要約 ───────────────────────────────────
        const summary = createTxSummary({
            txType, isSender, hash, from: signerAddr, to: hexToAddress(tx.recipientAddress ?? ''), time: ymdhms.slice(11, 16),
        });
        card.appendChild(summary);
        const addSummaryAmount = () => summary.querySelector('.txh-sum-amounts').appendChild(document.createElement('span'));

        // ── ヘッダー ─────────────────────────────────────────
        const header = document.createElement('div');
        header.className = 'txh-full'; // スマホでは隠す行
        header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-bottom:8px;';

        // Tx種別バッジ（Transfer は 送信 / 受取 に変更）
        let badgeLabel;
        if (txType === 16724) {
            badgeLabel = isSender ? '📤 送信' : '📥 受取';
        } else {
            badgeLabel = `< ${getTransactionType(txType)} >`;
        }
        const badge = document.createElement('span');
        badge.style.cssText = `
            display:inline-block;padding:3px 10px;border-radius:20px;
            font-size:11px;font-weight:bold;letter-spacing:.5px;
            background:linear-gradient(135deg,rgba(110,60,220,0.15),rgba(5,183,254,0.20));
            border:1px solid rgba(110,60,220,0.25);color:#5533aa;
        `;
        badge.textContent = badgeLabel;

        const dateEl = document.createElement('span');
        dateEl.style.cssText = 'font-size:13px;font-weight:700;color:#7E00FF;letter-spacing:.3px;';
        dateEl.textContent = ymdhms;

        const infoBtn = document.createElement('button');
        infoBtn.type = 'button';
        infoBtn.className = 'button-txinfo';
        infoBtn.style.cssText = 'font-size:11px;padding:3px 10px;white-space:nowrap;';
        infoBtn.id = `${EXPLORER}/transactions/${hash}`;
        infoBtn.onclick = function() { transaction_info(this.id); };
        infoBtn.innerHTML = '<i>⛓ Transaction Info ⛓</i>';

        header.appendChild(badge);
        header.appendChild(dateEl);
        header.appendChild(infoBtn);
        card.appendChild(header);

        // 区切り線
        const sep = document.createElement('div');
        sep.className = 'txh-full';
        sep.style.cssText = 'border-top:1px solid rgba(144,96,224,0.15);margin:0 -2px 8px;';
        card.appendChild(sep);

        // From
        const fromRow = document.createElement('div');
        fromRow.className = 'copy_container txh-full';
        fromRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:13px;color:#2f4f4f;line-height:1.6;';
        fromRow.innerHTML = `<span style="color:#aaa;min-width:38px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.4px;">From</span><span style="word-break:break-all;">${escapeHtml(signerAddr)}</span><input type="image" src="src/copy.png" class="copy_bt" height="16px" id="${escapeHtml(signerAddr)}" onclick="Onclick_Copy(this, this.id);" style="flex-shrink:0;opacity:0.6;"/>`;
        card.appendChild(fromRow);

        // ══════════════════════════════════════════════════════
        // TRANSFER (16724)
        // ══════════════════════════════════════════════════════
        if (txType === 16724) {
            const recipientAddress = hexToAddress(tx.recipientAddress ?? '');
            const toRow = document.createElement('div');
            toRow.className = 'copy_container txh-full';
            toRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:#2f4f4f;line-height:1.6;';
            toRow.innerHTML = `<span style="color:#aaa;min-width:38px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.4px;">To</span><span style="word-break:break-all;">${escapeHtml(recipientAddress)}</span><input type="image" src="src/copy.png" class="copy_bt" height="16px" id="${escapeHtml(recipientAddress)}" onclick="Onclick_Copy(this, this.id);" style="flex-shrink:0;opacity:0.6;"/>`;
            card.appendChild(toRow);

            const mosaics = tx.mosaics ?? [];
            if (mosaics.length === 0) {
                const d = document.createElement('div');
                d.className = 'txh-full';
                d.style.cssText = `font-size:13px;font-weight:bold;color:${isSender ? '#e05080' : '#20c060'};margin-bottom:4px;`;
                d.textContent = 'No mosaic';
                card.appendChild(d);
            }
            for (const m of mosaics) {
                const mosaicIdHex = m.id;
                const sumAmount = addSummaryAmount();
                const mosaicRow = document.createElement('div');
                mosaicRow.className = 'txh-full';
                mosaicRow.style.cssText = 'margin-bottom:6px;margin-top:4px;';
                const amountRow = document.createElement('div');
                amountRow.className = 'txh-full';
                amountRow.style.cssText = 'margin-bottom:8px;';
                card.appendChild(mosaicRow);
                card.appendChild(amountRow);

                (async () => {
                    try {
                        const { moInfo, names } = await getMosaicInfoCached(mosaicIdHex);
                        const dispAmt = (Number(m.amount) / 10 ** moInfo.divisibility).toLocaleString(undefined, { maximumFractionDigits: 6 });
                        const nameStr = names.length > 0 ? (typeof names[0] === 'object' ? names[0].name : names[0]) : mosaicIdHex;
                        const color = isSender ? '#e05080' : '#20c060';
                        const arrow = isSender ? '💸 ➡️' : '💰 ➡️';
                        mosaicRow.innerHTML = `<span style="color:${color};font-size:13px;font-weight:bold;">Mosaic : <big><strong>${escapeHtml(nameStr)}</strong></big></span>`;
                        amountRow.innerHTML = `<span style="color:${color};font-size:15px;">${arrow} <i><big><strong>${dispAmt}</strong></big></i></span>`;
                        const sign = Number(m.amount) === 0 ? '' : isSender ? '−' : '+';
                        sumAmount.innerHTML = `<b>${sign}${dispAmt}</b> ${escapeHtml(nameStr)}`;
                    } catch {
                        // 情報を取れないモザイク。数量は桁が決まらないので出さない
                        mosaicRow.textContent = `Mosaic : ${mosaicIdHex}`;
                        sumAmount.textContent = mosaicIdHex;
                    }
                })();
                imageJobs.push(() => _fetchNftImage(mosaicIdHex, card));
            }

            // メッセージ
            const { msgType, msgHex, text } = _decodeMsgPayload(tx.message ?? '');
            if (msgType === 1) {
                const senderPubKey = tx.signerPublicKey ?? tx.signerAddress ?? '';
                card.insertAdjacentHTML('beforeend', `<div style="color:#ff00ff;font-weight:bold;margin-top:10px;padding:6px 0;">🔒 暗号化メッセージ &lt;Encrypted Message&gt;</div>`);
                const decBtn = document.createElement('button');
                decBtn.type = 'button'; decBtn.textContent = '🔓 復号する';
                decBtn.style.cssText = 'margin:4px 0 8px;padding:6px 14px;cursor:pointer;border-radius:8px;';
                decBtn.onclick = () => Onclick_Decryption(senderPubKey, msgHex);
                card.appendChild(decBtn);
            } else if (text) {
                card.insertAdjacentHTML('beforeend', `<div class="txh-msg" style="color:#4169e1;font-family:'Hiragino Maru Gothic ProN W4';margin-top:10px;padding:6px 0;font-size:13px;line-height:1.6;">💬 ${escapeHtml(text)}</div>`);
            }
        }

        // ══════════════════════════════════════════════════════
        // AGGREGATE (16705 = Complete / 16961 = Bonded)
        // ══════════════════════════════════════════════════════
        if (txType === 16705 || txType === 16961) {
            // v3 REST API: ハッシュで個別取得して正確な内部Tx一覧を得る
            let innerTxs = tx.transactions ?? tx.innerTransactions ?? [];

            // 常にハッシュで個別Txを取得し直す（embedded queryは件数が不正確なため）
            if (hash) {
                try {
                    const fullTx = fullTxs.get(hash) ?? await fetchJson(new URL(`/transactions/confirmed/${hash}`, NODE));
                    if (!fullTxs.has(hash)) await resolveMosaicAliases(innerMosaics(fullTx), meta?.height);
                    const txns = fullTx?.transaction?.transactions ?? fullTx?.transactions ?? [];
                    if (txns.length > 0) {
                        innerTxs = txns;
                    }
                } catch(e) { console.warn('[Aggregate] full-tx fetch error:', e); }
            }

            const aggLabel = txType === 16961 ? 'AGGREGATE_BONDED' : 'AGGREGATE_COMPLETE';

            // ── カード外に出すコンテンツを先に収集 ──────────────
            const nftMosaicIds = new Set();
            const messages = new Set();

            for (const inner of innerTxs) {
                const itx = inner.transaction ?? inner;
                for (const m of (itx.mosaics ?? [])) {
                    if (m.id && m.id !== '6BED913FA20223F8' && m.id !== '72C0212E67A08BCE') {
                        nftMosaicIds.add(m.id);
                    }
                }
                const { msgType, text } = _decodeMsgPayload(itx.message ?? '');
                if (msgType !== 1 && text) messages.add(text);
            }

            // ── アコーディオンボタン ─────────────────────────
            const accBtn = document.createElement('button');
            accBtn.type = 'button';
            accBtn.className = 'txh-accordion-btn';
            const displayTxs = innerTxs.slice(0, 100); // 表示は最大100件
            accBtn.innerHTML = `<span class="txh-acc-arrow">▶</span><span class="txh-pc">&nbsp;${aggLabel}&nbsp;&nbsp;<span style="opacity:0.7;font-size:11px;">(${innerTxs.length} inner txs)</span></span><span class="txh-sp">内訳 ${innerTxs.length}件</span>`;

            // ── 内部Txリスト（初期は非表示） ────────────────────
            const innerList = document.createElement('div');
            innerList.className = 'txh-inner-list';
            innerList.style.display = 'none'; // 必ず閉じた状態で開始

            // アコーディオントグル
            accBtn.addEventListener('click', () => {
                const isOpen = accBtn.classList.toggle('open');
                innerList.style.display = isOpen ? 'block' : 'none';
            });

            // 内部Txを描画（データに存在するTxを全て表示、最大100件）
            for (const inner of displayTxs) {
                const itx     = inner.transaction ?? inner;
                const itxType = itx.type;

                const item = document.createElement('div');
                item.className = 'txh-inner-item';

                const itxSigRaw = itx.signerAddress ?? itx.signerPublicKey ?? '';
                const itxSigner = (itxSigRaw.length === 64) ? publicKeyToAddress(itxSigRaw) : hexToAddress(itxSigRaw);
                const itxIsSend = itxSigner === activeAddress;
                const itxTo     = itxType === 16724 ? hexToAddress(itx.recipientAddress ?? '') : '';
                const itxIsRecv = itxTo === activeAddress;

                // ── Tx種別バッジ（3パターン） ──────────────────
                let typeBadge;
                if (itxType === 16724) {
                    if (itxIsSend) {
                        // 自分 → 他人
                        typeBadge = `<span style="background:#e05080;color:#fff;border-radius:6px;padding:2px 8px;font-size:10px;font-weight:bold;">📤 送信</span>`;
                    } else if (itxIsRecv) {
                        // 他人 → 自分
                        typeBadge = `<span style="background:#20c060;color:#fff;border-radius:6px;padding:2px 8px;font-size:10px;font-weight:bold;">📥 受取</span>`;
                    } else {
                        // 他人 → 他人（送信元アドレスをバッジ右に表示）
                        typeBadge = `<span style="background:#888;color:#fff;border-radius:6px;padding:2px 8px;font-size:10px;font-weight:bold;">↔️ 他者送信</span> <span data-addr="${escapeHtml(itxSigner)}" style="font-size:11px;color:#777;font-family:monospace;">${escapeHtml(shortAddress(itxSigner))}</span>`;
                    }
                } else {
                    // Key Link 系: LINK / UNLINK + 省略公開鍵を表示
                    const KEY_LINK_TYPES = [16716, 16963, 16972]; // ACCOUNT/VRF/NODE_KEY_LINK
                    if (KEY_LINK_TYPES.includes(itxType)) {
                        const action    = itx.linkAction === 0 ? 'UNLINK' : 'LINK';
                        const actionClr = itx.linkAction === 0 ? '#e08020' : '#2090e0';
                        const linkedKey = itx.linkedPublicKey ?? itx.vrfPublicKey ?? itx.nodePublicKey ?? '';
                        // 公開鍵 → Symbolアドレスに変換して省略表示
                        const linkedAddr = linkedKey.length === 64 ? publicKeyToAddress(linkedKey) : linkedKey;
                        const shortLinked = shortAddress(linkedAddr);
                        typeBadge = `<span style="background:rgba(122,85,10,0.12);color:#7a550a;border-radius:6px;padding:2px 8px;font-size:10px;font-weight:bold;">${escapeHtml(getTransactionType(itxType))}</span>`
                            + ` <span style="background:${actionClr};color:#fff;border-radius:6px;padding:2px 8px;font-size:10px;font-weight:bold;">${action}</span>`
                            + (shortLinked ? ` <span style="font-size:11px;color:#666;font-family:monospace;">${escapeHtml(shortAddress(itxSigner))} → ${escapeHtml(shortLinked)}</span>` : '');
                    } else {
                        // その他Tx: 種別名のみ
                        typeBadge = `<span style="background:rgba(122,85,10,0.12);color:#7a550a;border-radius:6px;padding:2px 8px;font-size:10px;font-weight:bold;">${escapeHtml(getTransactionType(itxType))}</span>`;
                    }
                }

                let html = `<div style="margin-bottom:4px;">${typeBadge}</div>`;

                // TRANSFER の場合のみ To + モザイクを表示（Fromは冗長なので省略）
                if (itxType === 16724) {
                    html += `<div style="font-size:11px;color:#888;margin-bottom:4px;">→ <span data-addr="${escapeHtml(itxTo)}" style="color:#444;font-family:monospace;font-size:11px;">${escapeHtml(shortAddress(itxTo))}</span></div>`;
                    for (const m of (itx.mosaics ?? [])) {
                        const color = itxIsSend ? '#e05080' : (itxIsRecv ? '#20c060' : '#888');
                        html += `<div data-mosaic="${escapeHtml(m.id)}" data-amount="${escapeHtml(m.amount)}" style="display:inline-block;background:rgba(0,0,0,0.06);border-radius:8px;padding:3px 10px;font-size:12px;color:${color};font-weight:bold;margin-top:2px;">⏳ 取得中…</div>`;
                    }

                    // 暗号化メッセージ
                    const { msgType: itxMsgType } = _decodeMsgPayload(itx.message ?? '');
                    if (itxMsgType === 1) {
                        html += `<div style="font-size:11px;color:#ff00ff;margin-top:4px;">🔒 暗号化メッセージ</div>`;
                    }
                }

                item.innerHTML = html;
                innerList.appendChild(item);

                // TRANSFER のみモザイク名を非同期で差し替え（キャッシュ利用で重複API呼び出し防止）
                if (itxType === 16724) {
                    for (const m of (itx.mosaics ?? [])) {
                        (async (mId, amt, isSend, el) => {
                            const chip = el.querySelector(`[data-mosaic="${CSS.escape(mId)}"]`);
                            try {
                                const { moInfo, names } = await getMosaicInfoCached(mId);
                                const dispAmt = (Number(amt) / 10 ** moInfo.divisibility).toLocaleString(undefined, { maximumFractionDigits: 6 });
                                const nm = names.length > 0 ? (typeof names[0] === 'object' ? names[0].name : names[0]) : mId;
                                const color = isSend ? '#e05080' : '#20c060';
                                if (chip) chip.innerHTML = `<span style="color:${color};"><strong>${escapeHtml(nm)}</strong>&nbsp;<span style="font-weight:normal;">${dispAmt}</span></span>`;
                            } catch {
                                // 404等: モザイクIDをそのまま表示 + 数量
                                const rawAmt = chip?.dataset?.amount ?? amt;
                                if (chip) chip.innerHTML = `<span style="color:#999;font-size:11px;">${escapeHtml(mId)} (${escapeHtml(rawAmt)})</span>`;
                            }
                        })(m.id, m.amount, itxIsSend, item);
                    }
                }
            }


            card.appendChild(accBtn);
            card.appendChild(innerList);

            // アコーディオン外：重複排除NFT画像
            if (nftMosaicIds.size > 0) {
                const nftArea = document.createElement('div');
                nftArea.className = 'txh-nft-center';
                card.appendChild(nftArea);
                imageJobs.push(async () => {
                    for (const mid of nftMosaicIds) await _fetchNftImage(mid, nftArea);
                });
            }

            // アコーディオン外：重複排除メッセージ
            for (const msg of messages) {
                card.insertAdjacentHTML('beforeend', `<div class="txh-msg" style="color:#4169e1;font-family:'Hiragino Maru Gothic ProN W4';margin-top:10px;padding:6px 0;font-size:13px;line-height:1.6;">💬 ${escapeHtml(msg)}</div>`);
            }
        }


        // ══════════════════════════════════════════════════════
        // NAMESPACE_REGISTRATION (16718)
        // ══════════════════════════════════════════════════════
        if (txType === 16718) {
            const label = tx.registrationType === 0 ? 'root Namespace 登録' : 'sub Namespace 登録';
            card.insertAdjacentHTML('beforeend', `<div style="font-size:13px;color:#008b8b;margin-top:4px;">${label} : <big><strong>${escapeHtml(tx.name)}</strong></big></div>`);
        }

        // ══════════════════════════════════════════════════════
        // MOSAIC_SUPPLY_REVOCATION (17229)
        // ══════════════════════════════════════════════════════
        if (txType === 17229) {
            const mid = tx.mosaicId;
            const dm = document.createElement('div'), da = document.createElement('div');
            card.appendChild(document.createElement('div')).innerHTML =
                `<div class="copy_container"><font color="#2f4f4f">♻️回収先♻️ : ${escapeHtml(tx.sourceAddress)}</font></div>`;
            card.appendChild(dm); card.appendChild(da);
            (async () => {
                try {
                    const moInfo = await getMosaicInfo(mid);
                    const dispAmt = (Number(tx.amount) / 10 ** moInfo.divisibility).toLocaleString(undefined, { maximumFractionDigits: 6 });
                    dm.innerHTML = `<font color="#3399FF">Mosaic 回収 : <big><strong>${escapeHtml(mid)}</strong></big></font>`;
                    da.innerHTML = `<font color="#3399FF" size="+1">💰➡️ <i><big><strong>${dispAmt}</strong></big></i></font>`;
                } catch { }
            })();
        }

        // ══════════════════════════════════════════════════════
        // MOSAIC_SUPPLY_CHANGE (16973)
        // ══════════════════════════════════════════════════════
        if (txType === 16973) {
            const label = tx.action === 0 ? '減少 ⬇️' : '増加 ⬆️';
            card.insertAdjacentHTML('beforeend', `<div style="color:#3399FF;">Mosaic : ${escapeHtml(tx.mosaicId)}<br><big><strong>${label} ${Number(tx.delta)}</strong></big></div>`);
        }

        // ══════════════════════════════════════════════════════
        // HASH_LOCK (16712)
        // ══════════════════════════════════════════════════════
        if (txType === 16712) {
            card.insertAdjacentHTML('beforeend', `<div class="txh-full" style="font-size:13px;color:#888;margin-top:4px;">🔒 Hash Lock</div>`);
        }

        if (renderId !== txRenderId) return;
        const day = ymdhms.slice(0, 10);
        if (day !== lastDay) { // スマホ用の日付の見出し
            const dayEl = document.createElement('div');
            dayEl.className = 'txh-day';
            const [y, m, d] = day.split('-').map(Number);
            dayEl.textContent = `${y}年${m}月${d}日`;
            dom_txInfo.appendChild(dayEl);
            lastDay = day;
        }
        dom_txInfo.appendChild(card);
    }

    // 画像は2件ずつ、上から順に。ページを切り替えたら残りはやめる
    const runImageJobs = async () => {
        while (imageJobs.length > 0 && renderId === txRenderId) await imageJobs.shift()().catch(() => {});
    };
    runImageJobs();
    runImageJobs();
}





// ─────────────────────────────────────────────────────────────────────────────
// 承認後の画面更新（ページはリロードしない）
// ─────────────────────────────────────────────────────────────────────────────

const SEND_FORM_IDS = ['form-addr', 'form-amount', 'form-message'];
let sentForm = null; // 最後に送信したときのフォームの内容

function sendFormValues() {
    return JSON.stringify(SEND_FORM_IDS.map(id => document.getElementById(id)?.value ?? ''));
}

function clearSendForm() {
    for (const id of SEND_FORM_IDS) {
        const el = document.getElementById(id);
        if (el) el.value = '';
    }
}

async function showChainInfo() {
    const chain = await getChainInfo();
    const [latestBlock, finalizedBlock] = await Promise.all([
        getBlockByHeight(chain.height),
        getBlockByHeight(chain.latestFinalizedBlock.height),
    ]);

    setHTML('chain_height',
        `[ <a target="_blank" href="${EXPLORER}/blocks/${escapeHtml(chain.height)}">${escapeHtml(chain.height)}</a> ]　日時: ${dispTimeStamp(Number(latestBlock.timestamp), epochAdjustment)}`);
    setHTML('finalized_chain_height',
        `[ <a target="_blank" href="${EXPLORER}/blocks/${escapeHtml(chain.latestFinalizedBlock.height)}">${escapeHtml(chain.latestFinalizedBlock.height)}</a> ]　日時: ${dispTimeStamp(Number(finalizedBlock.timestamp), epochAdjustment)}`);
}

let refreshTimer = null;
let refreshQueue = Promise.resolve();

// 続けて承認されたときは1回にまとめ、前の更新が終わってから次を始める
// 画面の上に短いお知らせを出す。入力中のダイアログや署名の確認画面は閉じない
function showNotice(title, detail) {
    let area = document.getElementById('notice-area');
    if (!area) {
        area = document.createElement('div');
        area.id = 'notice-area';
        area.setAttribute('role', 'status');
        document.body.appendChild(area);
    }
    const notice = document.createElement('div');
    notice.className = 'notice';
    const titleEl = document.createElement('div');
    titleEl.className = 'notice-title';
    titleEl.textContent = title;
    notice.appendChild(titleEl);
    if (detail) {
        const detailEl = document.createElement('div');
        detailEl.className = 'notice-detail';
        detailEl.textContent = detail;
        notice.appendChild(detailEl);
    }
    notice.addEventListener('click', () => notice.remove());
    setTimeout(() => notice.remove(), 6000);
    area.appendChild(notice);
}

// 転送されたモザイクを「1.5 symbol.xym」の形にする。取得できなければ空文字
async function transferSummary(mosaics) {
    const m = mosaics?.[0];
    if (!m) return '';
    try {
        if (m.id.toUpperCase() === XYM_ALIAS_ID) m.id = XYM_ID; // 別名のまま届くことがある
        const { moInfo, names } = await getMosaicInfoCached(m.id);
        const amount = (Number(m.amount) / 10 ** moInfo.divisibility).toLocaleString(undefined, { maximumFractionDigits: 6 });
        const name = names[0]?.name ?? names[0] ?? m.id;
        return `${amount} ${name}` + (mosaics.length > 1 ? ` ほか${mosaics.length - 1}種類` : '');
    } catch { return ''; }
}

const noticedHashes = new Set();
async function notifyConfirmed(tx, isOwnTx) {
    const hash = tx.meta?.hash;
    if (noticedHashes.has(hash)) return; // 同じ取引が2回届いても1回だけ出す
    if (hash) noticedHashes.add(hash);
    if (tx.transaction?.type !== 0x4154) {
        showNotice('✅ トランザクションが承認されました');
        return;
    }
    const summary = await transferSummary(tx.transaction.mosaics);
    showNotice(isOwnTx ? '✅ 送金が承認されました' : '📥 受け取りが承認されました', summary);
}

function scheduleRefresh(address, hash) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshQueue = refreshQueue
            .then(() => refreshAccountView(address, hash))
            .catch(e => console.error('[refresh] 画面の更新に失敗:', e));
    }, 1000);
}

async function loadAccount(address) {
    const accountData = await getAccountInfo(address);
    if (address === window.SSS?.activeAddress) await initAccountDisplay(accountData);
}

async function refreshAccountView(address, hash) {
    // 通知の直後はRESTにまだ反映されていないことがあるので、取得できるまで待つ（最大10秒）
    for (let i = 0; hash && i < 10 && address === window.SSS?.activeAddress; i++) {
        const res = await fetch(new URL(`/transactions/confirmed/${hash}`, NODE)).catch(() => null);
        if (res?.ok) break;
        await new Promise(r => setTimeout(r, 1000));
    }
    await loadAccount(address);
    if (address !== window.SSS?.activeAddress) return; // 待つ間にアカウントが切り替わった
    select_Page(); // 表示中のページのまま履歴を読み直す
    await showChainInfo();
    await updateMsigBadge(address);
}

// ─────────────────────────────────────────────────────────────────────────────
// メイン初期化
// ─────────────────────────────────────────────────────────────────────────────

async function main() {

    // バージョン表示
    setHTML('version', 'v2.0.0　|　Powered by SYMBOL (SDK v3)');

    // ハンバーガーメニュー
    const nav = document.getElementById('nav-wrapper');
    document.getElementById('js-hamburger')?.addEventListener('click', () => nav.classList.toggle('open'));
    document.getElementById('js-black-bg')?.addEventListener('click', () => nav.classList.remove('open'));

    // SDKは大きいので最初に読み始め、待つのは使う直前（initNetwork の中）にする
    loadSDK().catch(e => console.error('[main] SDKの読み込みに失敗:', e));

    // SSS拡張が window.SSS を用意するのを待つ。KeyStoneでは待たない
    if (!window.catapult) await new Promise(r => setTimeout(r, 1000));

    // SSS チェック（未リンクでも return しない）
    if (typeof window.isAllowedSSS === 'function') {
        console.log('SSS_Link=', window.isAllowedSSS());
        window.requestSSS?.(); // リンクダイアログを要求
    }

    // ノード初期化（SSS link 状態に関わらず実行）
    await setupKeyStone(); // KeyStone内では window.SSS を用意する（ノード選択がアドレスを見る）
    const node = await getAvailableNode();
    await initNetwork(node);

    // SDK 初期化完了フラグをセット
    // （SSSWindow がここより先に発火していた場合は initAccountAndUI を今すぐ呼ぶ）
    _sdkReady = true;

    // index.html内の通常<script>からNodeURLを参照できるように公開
    window.ventus_NODE = NODE;

    console.log('ノード:', NODE);

    // ネットワークタイプ表示
    const dom_netType = document.getElementById('netType');
    const dom_account_name = document.getElementById('account_name');
    if (networkType === 104) {
        dom_netType.innerHTML = `<font color="#ff00ff">< MAIN_NET ></font>`;
        dom_account_name.innerHTML = `<font color="#ff00ff">${escapeHtml(window.SSS?.activeName)}</font>`;
    } else if (networkType === 152) {
        dom_netType.innerHTML = `<font color="ff8c00">< TEST_NET ></font>`;
        dom_account_name.innerHTML = `<font color="#ff8c00">${escapeHtml(window.SSS?.activeName)}</font>`;
    }

    // SSSWindow が SDK より先に発火していた場合 → 今すぐアカウント初期化
    if (_sssWindowCaught) {
        console.log('[main] SSSWindow 既に発火済み → initAccountAndUI()');
        await initAccountAndUI();
        return;
    }

    // 現時点で既にリンク済みならすぐにアカウント情報を取得
    const activeAddress = window.SSS?.activeAddress;
    if (!activeAddress) {
        // 指で操作する端末（スマホ・タブレット）にはSSS拡張を入れられないので、Kusabitを案内する
        const isTouchDevice = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
        if (typeof window.SSS === 'undefined' && isTouchDevice) {
            if (dom_account_name) dom_account_name.innerHTML = `<font color="gray">ウォレット未接続</font>`;
            // Kusabitの中で接続に失敗したときは、setupKeyStone() がエラーを出している
            if (!window.catapult) Swal.fire({
                title: 'スマホで使うには',
                html: `
                    <p>Kusabitのアプリ内ブラウザで<br>開いてください。</p>
                    <p><strong>https://ventus-wallet.net</strong></p>
                    <p class="kusabit-links">
                        <a href="https://apps.apple.com/jp/app/kusabit/id6847538623" target="_blank" rel="noopener noreferrer">App Store</a>
                        <a href="https://play.google.com/store/apps/details?id=one.kusabist.kusabit" target="_blank" rel="noopener noreferrer">Google Play</a>
                    </p>
                    <a href="https://wallet.kusabist.one/" target="_blank" rel="noopener noreferrer">Kusabitについて</a>`,
                icon: 'info',
                confirmButtonText: 'わかりました',
                confirmButtonColor: '#8a1fd6',
            });
        } else if (typeof window.SSS === 'undefined') {
            // Extension 自体が未インストール → オンボーディングモーダル表示
            if (dom_account_name) dom_account_name.innerHTML = `<font color="gray">SSS Extension が未インストールです</font>`;
            Swal.fire({
                title: '⚡ SSS Extension が必要です',
                width: '540px',
                html: `
                    <p style="margin-bottom:14px;">Ventus Wallet を使うには <strong>SSS Extension</strong> のインストールが必要です。</p>
                    <ol style="text-align:left; line-height:2.4; padding-left:24px; white-space:nowrap;">
                        <li>🔧 <a href="https://chrome.google.com/webstore/detail/sss-extension/lliohepcpicdffkfknizddecpmlnmkp" target="_blank" rel="noopener noreferrer" style="color:#e65100; font-weight:bold;">SSS Extension をインストール</a>（Chrome 拡張機能）</li>
                        <li>🔑 拡張機能を開いてアカウントを作成 または 秘密鍵をインポート</li>
                        <li>🖱️ ページ上で右クリック →「<strong>Link to SSS</strong>」を選択</li>
                    </ol>
                    <div style="margin-top:18px;">
                        <a href="https://docs.sss-symbol.com/ja/category/users-guide" target="_blank" rel="noopener noreferrer"
                           style="display:inline-block; padding:8px 20px; background:#1976d2; color:#fff; border-radius:8px; font-size:14px; font-weight:bold; text-decoration:none;">
                            📖 SSS Extension 使い方ガイド
                        </a>
                    </div>
                `,
                icon: 'info',
                confirmButtonText: 'わかりました',
                confirmButtonColor: '#ffa000',
                allowOutsideClick: true,
            });
        } else {
            // Extension はあるがアカウント未リンク → 既存メッセージ
            if (dom_account_name) dom_account_name.innerHTML = `<font color="gray">SSS未接続 - SSSをリンクしてください</font>`;
        }
        return;
    }

    watchKeyStoneAccount(switchAccount);
    await openAccount(activeAddress);
}

// Kusabitでアカウントが切り替わったとき、ページを読み直さずに新しいアカウントを表示する
async function switchAccount(account) {
    const dom_account_name = document.getElementById('account_name');
    if (!account) {
        dom_account_name.innerHTML = `<font color="gray">ウォレット未接続</font>`;
        showNotice('Kusabitとの接続が解除されました');
        return;
    }
    if (account.networkType !== networkType) {
        location.reload(); // ノードの選び直しから必要
        return;
    }

    // 前のアカウントの表示を残さない。数量は、別のモザイクを同じ数量で送らないように消す
    clearTimeout(refreshTimer);
    sentForm = null;
    for (const id of ['wallet-addr', 'wallet-xym', 'aInfo-addr', 'aInfo-pubkey', 'importance', 'hv_status', 'hv_node', 'wallet-transactions']) setHTML(id, '');
    for (const el of document.querySelectorAll('.form-mosaic_ID, .mosaic_ID2')) el.innerHTML = '';
    for (const id of ['form-amount', 'form-amount2']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
    }
    document.getElementById('popup')?.classList.remove('is-show');
    document.getElementById('page_num1').value = 1;

    dom_account_name.innerHTML = `<font color="${networkType === 104 ? '#ff00ff' : '#ff8c00'}">${escapeHtml(account.name)}</font>`;
    showNotice('アカウントが切り替わりました', account.name);
    await openAccount(account.address);
}

// アカウントに関わる表示・ボタン・通知を用意する
async function openAccount(activeAddress) {
    // グローバル関数として公開（HTML の onclick から呼び出せるように）
    window.Onclick_Copy = Onclick_Copy;
    window.transaction_info = transaction_info;
    window.getTransactionType = getTransactionType;
    window.dispTimeStamp = dispTimeStamp;
    window.dispAmount = dispAmount;
    window.showReceiptInfo = showReceiptInfo;

    // Tx送信関数（HTMLのonclickから呼び出される）
    window.handleSSS = () => handleSSS(activeAddress);
    window.handleSSS_agg = () => handleSSS_agg(activeAddress);
    window.handleSSS_msig = () => handleSSS_msig(activeAddress);

    // 追加機能（v3移植）
    window.Onclick_mosaic = () => Onclick_mosaic(activeAddress);
    window.mosaic_supply = () => mosaic_supply();
    window.revoke_mosaic = () => revoke_mosaic(activeAddress);
    window.Onclick_Namespace = () => Onclick_Namespace();
    window.Onclick_subNamespace = () => Onclick_subNamespace();
    window.load_root_namespaces = () => load_root_namespaces();
    window.load_alias_namespaces = () => load_alias_namespaces();
    window.alias_Link = () => alias_Link();
    window.alias_type_change = () => alias_type_change();
    window.Metadata = () => Metadata(activeAddress);
    window.Msig_account = () => Msig_account(activeAddress);
    window.loadMsigPanelInfo = () => loadMsigPanelInfo();
    window.handleSSS_multisig = () => handleSSS_multisig(activeAddress);
    window.handleSSS_dona = () => handleSSS_dona(activeAddress);
    window.handleSSS_harvest = () => handleSSS_harvest(activeAddress);

    // 追加グローバル関数（v3移植・復元分）
    window.loadMsigPanelInfo  = () => loadMsigPanelInfo();
    window.loadMsigTree       = () => loadMsigTree();
    window.loadMsigSendModal  = () => loadMsigSendModal();
    window.select_Page        = () => select_Page();
    window.select_Page_mosa1  = () => select_Page_mosa1();
    window.select_Page_namespace = () => select_Page_namespace();
    window.select_Page_meta   = () => select_Page_meta();
    window.holder_list        = () => holder_list();
    window.ex_date1           = () => ex_date1();
    window.ex_date2           = () => ex_date2();
    window.feeCalc            = () => feeCalc();
    window.MetaKey_select     = () => MetaKey_select();
    window.updateSupplyPlaceholder = () => updateSupplyPlaceholder();
    window.formatSupplyAmountInput = () => formatSupplyAmountInput();

    // WebSocket 接続
    connectWebSocket(
        activeAddress,
        (tx) => {
            const audio2 = new Audio('./src/ding2.ogg');
            audio2.currentTime = 0;
            audio2.play();
            const popup = document.getElementById('popup');
            if (popup) popup.classList.remove('is-show');
            const audioVentus = new Audio('./src/ventus.mp3');
            audioVentus.play();
            // 自分が送った転送以外のTx（モザイク作成・一括送信など）は、変わる画面が多いので従来どおりリロード
            const isOwnTx = tx.transaction?.signerPublicKey?.toUpperCase() === window.SSS.activePublicKey.toUpperCase();
            notifyConfirmed(tx, isOwnTx);
            if (isOwnTx && tx.transaction.type !== 0x4154) {
                // Bonded TX が pending中はリロードしない（リロードすると partialAdded が消える）
                if (!sessionStorage.getItem('_pendingBondedPayload')) {
                    setTimeout(() => location.reload(), 5000);
                }
                return;
            }
            // 送信済みの内容がフォームに残っていれば消す（二重送信の防止）。次の入力を始めていたら触らない
            if (isOwnTx && sentForm !== null && sentForm === sendFormValues()) clearSendForm();
            if (isOwnTx) sentForm = null;
            scheduleRefresh(activeAddress, tx.meta?.hash);
        },
        (tx) => {
            const audio1 = new Audio('./src/ding.ogg');
            audio1.currentTime = 0;
            audio1.play();
            const popup = document.getElementById('popup');
            if (popup) popup.classList.add('is-show');
        },
        (tx) => handlePartialTx(tx, activeAddress, XYM_ID)
    );

    // ① 急ぐもの: 残高と送金フォーム・取引履歴・チェーン情報・アカウント種別を同時に読む
    const failed = (name) => (e) => console.error(`[main] ${name}の読み込みに失敗:`, e);
    const account = refreshQueue.then(() => loadAccount(activeAddress)).catch(failed('アカウント')); // 前のアカウントの表示中なら、終わってから
    refreshQueue = account; // 読み込み中に承認が届いたら、終わってから更新する
    showChainInfo().catch(failed('チェーン情報'));
    updateMsigBadge(activeAddress);
    // ページ変更は index.html の onchange="select_Page()" で処理
    await Promise.all([account, showTransactions(activeAddress, 1).catch(failed('取引履歴'))]);

    // ② あとでよいもの: ダイアログの中身とサムネイル
    const loadHarvests = async () => {
        // ハーベスト表示
        loadHarvestStatus(activeAddress);        // 委任ノード・ステータス表示（非同期・並行）
        // ハーベスト履歴ページ番号をリセット（ポップアップ初期表示）
        harvestPageNumber = 0;
        // テーブルをクリア（ポップアップ再表示時に重複しないよう）
        const harvestTbody = document.querySelector('#harvest tbody, #harvest');
        if (harvestTbody) {
            // thead以外の行を削除
            [...harvestTbody.querySelectorAll('tr')].forEach(tr => {
                if (!tr.closest('thead')) tr.remove();
            });
        }
        // さらに読み込むボタンを再表示
        document.getElementById('harvests_footer')?.style.removeProperty('display');
        await getHarvests(15, activeAddress);
        // onclick で上書き（addEventListener では毎回追加されて二重実行になる）
        const moreBtn = document.getElementById('harvests_more');
        if (moreBtn) moreBtn.onclick = () => getHarvests(15, activeAddress);
    };

    loadHarvests().catch(failed('ハーベスト')).then(releaseThumbs);
    await loadMsigPanelInfo();

    // ─── 起動時: リロード後の pending Bonded TX を確認して announce ───
    const pendingBonded = sessionStorage.getItem('_pendingBondedPayload');
    if (pendingBonded) {
        console.log('[main] pending Bonded TX を検出 → announce します');
        try {
            await announceTransaction(pendingBonded, true);
            sessionStorage.removeItem('_pendingBondedPayload');
            Swal.fire({ title: 'Bonded TX を送信しました！', text: '連署者の署名を待っています。', icon: 'success' });
        } catch (e) {
            console.warn('[main] pending Bonded announce 失敗:', e);
            // payload はそのまま残しておく（次回リロード時に再試行）
        }
    }

    // ─── 起動時: 署名待ち Partial TX を確認してダイアログ表示 ───
    try {
        const partialResult = await searchPartialTransactions({ address: activeAddress, pageSize: 10 });
        const partialTxs = partialResult?.data ?? [];
        for (const txItem of partialTxs) {
            const txData = { meta: txItem.meta, transaction: txItem.transaction };
            await handlePartialTx(txData, activeAddress, XYM_ID);
        }
    } catch (e) {
        console.warn('[main] partial TX 確認失敗:', e);
    }

    console.log('[main] 初期化完了');
}

// SSSWindow（SSS リンク完了）後にアカウント関連の初期化を行う
// main() が SSS 未接続のまま起動した場合でも、後から呼ばれる
async function initAccountAndUI() {
    const addr = window.SSS?.activeAddress;
    if (!addr) { console.warn('[initAccountAndUI] activeAddress が取得できません'); return; }

    // ネットワーク名表示を更新
    const dom_account_name = document.getElementById('account_name');
    if (networkType === 104 && dom_account_name) {
        dom_account_name.innerHTML = `<font color="#ff00ff">${escapeHtml(window.SSS?.activeName)}</font>`;
    } else if (dom_account_name) {
        dom_account_name.innerHTML = `<font color="#ff8c00">${escapeHtml(window.SSS?.activeName)}</font>`;
    }

    try {
        const accountData = await getAccountInfo(addr);
        await initAccountDisplay(accountData);
    } catch (e) { console.error('[initAccountAndUI]', e); }

    // グローバル関数として公開
    window.handleSSS = () => handleSSS(addr);
    window.handleSSS_agg = () => handleSSS_agg(addr);
    window.handleSSS_msig = () => handleSSS_msig(addr);
    window.Onclick_mosaic = () => Onclick_mosaic(addr);
    window.mosaic_supply = () => mosaic_supply();
    window.revoke_mosaic = () => revoke_mosaic(addr);
    window.Onclick_Namespace = () => Onclick_Namespace();
    window.Onclick_subNamespace = () => Onclick_subNamespace();
    window.load_root_namespaces = () => load_root_namespaces();
    window.load_alias_namespaces = () => load_alias_namespaces();
    window.alias_Link = () => alias_Link();
    window.alias_type_change = () => alias_type_change();
    window.Metadata = () => Metadata(addr);
    window.Msig_account = () => Msig_account(addr);
    window.loadMsigPanelInfo = () => loadMsigPanelInfo();
    window.handleSSS_multisig = () => handleSSS_multisig(addr);
    window.handleSSS_dona = () => handleSSS_dona(addr);
    window.handleSSS_harvest = () => handleSSS_harvest(addr);
    window.loadMsigPanelInfo = () => loadMsigPanelInfo();
    window.loadMsigTree = () => loadMsigTree();
    window.loadMsigSendModal = () => loadMsigSendModal();
    window.select_Page = () => select_Page();
    window.select_Page_mosa1 = () => select_Page_mosa1();
    window.select_Page_namespace = () => select_Page_namespace();
    window.select_Page_meta = () => select_Page_meta();
    window.holder_list = () => holder_list();
    window.ex_date1 = () => ex_date1();
    window.ex_date2 = () => ex_date2();
    window.feeCalc = () => feeCalc();
    window.MetaKey_select = () => MetaKey_select();
    window.updateSupplyPlaceholder = () => updateSupplyPlaceholder();
    window.formatSupplyAmountInput = () => formatSupplyAmountInput();

    console.log('[initAccountAndUI] step: window assignments done');
    releaseThumbs();
    // initMsigAddButton は未実装（将来実装予定）
    console.log('[initAccountAndUI] step: before updateMsigBadge');
    try { await updateMsigBadge(addr); } catch(e) { console.warn('[initAccountAndUI] updateMsigBadge error:', e); }
    console.log('[initAccountAndUI] アカウント初期化完了:', addr);
}

// ─────────────────────────────────────────────────────────────────────────────
// 通常転送トランザクション送信
// ─────────────────────────────────────────────────────────────────────────────

async function handleSSS(activeAddress) {
    // フォーム値を取得
    const toAddress = (document.getElementById('form-addr')?.value ?? '').replace(/[^A-Za-z2-7]/g, '').toUpperCase();
    const mosaicIdHex = document.querySelector('.select_m1')?.value ?? '';
    const amountRaw = (document.getElementById('form-amount')?.value ?? '').normalize('NFKC').trim(); // 全角の数字も受け付ける
    const message = document.getElementById('form-message')?.value ?? '';
    const isEncrypted = document.getElementById('form-enc')?.checked ?? false;

    // 入力バリデーション
    if (!toAddress) {
        Swal.fire({ title: '宛先アドレスを入力してください。', icon: 'warning' });
        return;
    }
    if (!mosaicIdHex) {
        Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' });
        return;
    }
    // 数量0の転送（メッセージだけ送るなど）は有効。空欄は入力忘れと区別できないので止める
    if (!amountRaw) {
        Swal.fire({ title: '数量を入力してください。', text: 'メッセージだけを送る場合は 0 と入力してください。', icon: 'warning' });
        return;
    }
    if (!(Number(amountRaw) >= 0)) {
        Swal.fire({ title: '数量は0以上の数字で入力してください。', icon: 'warning' });
        return;
    }
    if (byteLengthUTF8(message) > 1023) {
        Swal.fire({ title: `メッセージが${byteLengthUTF8(message)}バイト。1023バイト以下にしてください。` });
        return;
    }

    try {
        let msgData = message; // string(平文) または Uint8Array(暗号化済み)
        let amount;

        if (isEncrypted && message) {
            // ─ 暗号化送信 ─────────────────────────────────────────────────────
            // 公開鍵を取得したらすぐ1つ目のダイアログを開く
            // モザイク情報はダイアログと並行して取得
            let recipientPubKey = null;
            try {
                const accInfo = await getAccountInfo(toAddress);
                recipientPubKey = accInfo.publicKey;
            } catch {
                Swal.fire({ title: '暗号化失敗', text: '宛先の公開鍵を取得できません。', icon: 'warning' });
                return;
            }

            // 1つ目のSSSダイアログ（暗号化）と getMosaicInfo を同時に実行
            window.SSS.setMessage(message, recipientPubKey);
            const [encMsg, mo] = await Promise.all([
                window.SSS.requestSignEncription(),   // ← すぐにダイアログが開く
                getMosaicInfo(mosaicIdHex),            // ← その間にモザイク情報取得
            ]);

            const div = mo.divisibility;
            amount = toAtomicAmount(amountRaw, div);

            // [ENC] workaround: SSS Extension は type=0x01 転送を SIGN できないため、
            // 暗号化ペイロードを "[ENC]<hexPayload>" 形式の平文メッセージとして送信する
            let rawHex = '';
            if (encMsg instanceof Uint8Array) {
                const bytes = (encMsg[0] === 0x01) ? encMsg.slice(1) : encMsg;
                rawHex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
            } else if (typeof encMsg === 'string' && encMsg.length > 0) {
                rawHex = encMsg.replace(/^0x/i, '').toUpperCase();
            } else if (encMsg && typeof encMsg === 'object' && encMsg.payload) {
                rawHex = encMsg.payload.replace(/^0x/i, '').toUpperCase();
            } else {
                console.warn('[handleSSS] 暗号化メッセージの形式が不明。平文で送信します。', encMsg);
            }
            if (rawHex) {
                msgData = '[ENC]' + rawHex;  // string → buildTransferTx が 0x00 プレフィックスを付与
            }

            // SSS 1つ目のダイアログが閉じてから 2つ目を開くまでの待機（race condition 防止）
            // v2 の script.js も setTimeout 1000ms を使用していた
            await new Promise(r => setTimeout(r, 1000));

        } else {
            // ─ 平文送信 ───────────────────────────────────────────────────────
            const mo = await getMosaicInfo(mosaicIdHex);
            const div = mo.divisibility;
            amount = toAtomicAmount(amountRaw, div);
        }

        const tx = buildTransferTx(toAddress, mosaicIdHex, amount, msgData, window.SSS.activePublicKey);
        console.log('[handleSSS] tx built. fee:', tx.fee?.value);

        const formAtSend = sendFormValues();
        const signedPayload = await signAndAnnounce(tx);
        sentForm = formAtSend;
        console.log('[handleSSS] 送信成功:', signedPayload);
        // 送信成功通知はユニコーンポップアップに任せる（Swal は二重になるため省略）
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[handleSSS] エラー詳細:', e?.name, e?.message, e);
        Swal.fire({ title: '送信失敗', text: e?.message ?? String(e), icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Aggregate Complete（一括送信）
// ─────────────────────────────────────────────────────────────────────────────

async function handleSSS_agg(activeAddress) {
    // index.html のグローバル変数（CSV読み込み済み）
    // eslint-disable-next-line no-undef
    const addr1 = window._agg_address1 ?? [];
    const amt1 = window._agg_amount1 ?? [];
    const mos1 = window._agg_mosaic1 ?? [];
    const msg1 = window._agg_message1 ?? [];

    // フォーム値（CSVに個別値がない行で使うデフォルト）
    const defaultMosaicIdHex = document.querySelector('.select_m1')?.value ?? '';
    const defaultAmount = document.getElementById('form-amount2')?.value ?? '0';
    const defaultMessage = document.getElementById('form-message2')?.value ?? '';

    if (addr1.length === 0) {
        Swal.fire({ title: 'CSVファイルを選択してください。', icon: 'warning' });
        return;
    }
    if (!defaultMosaicIdHex) {
        Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' });
        return;
    }

    try {
        // モザイク可分性を取得
        const moInfo = await getMosaicInfo(defaultMosaicIdHex);
        let defaultDiv = moInfo.divisibility;

        const signerPubKey = window.SSS.activePublicKey;
        const innerTxs = [];

        for (let i = 0; i < addr1.length; i++) {
            const toAddress = (addr1[i] ?? '').replace(/[^A-Za-z2-7]/g, '').toUpperCase();
            if (!toAddress) continue;

            // 行ごとに上書き可能な値
            const amountRaw = (amt1[i] !== undefined && amt1[i] !== '') ? amt1[i] : defaultAmount;
            let mosaicId = (mos1[i] !== undefined && mos1[i] !== '') ? mos1[i] : defaultMosaicIdHex;
            const message = (msg1[i] !== undefined && msg1[i] !== '') ? msg1[i] : defaultMessage;

            // 行ごとにモザイクIDが変わる場合は可分性を再取得
            let div = defaultDiv;
            if (mosaicId !== defaultMosaicIdHex) {
                try {
                    const mi = await getMosaicInfo(mosaicId);
                    div = mi.divisibility;
                } catch {
                    mosaicId = defaultMosaicIdHex;
                    div = defaultDiv;
                }
            }

            const amount = toAtomicAmount(amountRaw, div, `${i + 1}行目: `);
            innerTxs.push(buildEmbeddedTransferTx(toAddress, mosaicId, amount, message, signerPubKey));
        }

        if (innerTxs.length === 0) {
            Swal.fire({ title: '有効なアドレスがありません。', icon: 'warning' });
            return;
        }

        const aggregateTx = buildAggregateCompleteTx(innerTxs, signerPubKey, 0, 100);

        // 手数料表示
        const feeXym = Number(aggregateTx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('agg_fee1');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM　　</p>`;

        await signAndAnnounce(aggregateTx);
        console.log('[handleSSS_agg] announced');

        // WebSocket検知を待たずに直接ポップアップ＋効果音を鳴らす
        const audio1 = new Audio('./src/ding.ogg');
        audio1.currentTime = 0;
        audio1.play();
        const popup = document.getElementById('popup');
        if (popup && !popup.classList.contains('is-show')) popup.classList.add('is-show');

    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[handleSSS_agg]', e);
        Swal.fire({ title: '送信失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// マルチシグ転送（旧 handleSSS_msig → 今は Bonded 非対応のスタブ）
// ─────────────────────────────────────────────────────────────────────────────

async function handleSSS_msig(activeAddress) {
    console.log('[handleSSS_msig] v3実装');
}

// ─────────────────────────────────────────────────────────────────────────────
// モザイク作成
// ─────────────────────────────────────────────────────────────────────────────

async function Onclick_mosaic(activeAddress) {
    const supplyAmount = Number(document.getElementById('SupplyAmount')?.value ?? 0);
    const duration = BigInt(document.getElementById('Duration1')?.value ?? 0);
    const divisibility = Number(document.getElementById('Divisibility')?.value ?? 0);
    const supplyMutable = document.getElementById('Supply_M')?.checked ?? false;
    const transferable = document.getElementById('Transferable')?.checked ?? true;
    const restrictable = document.getElementById('Restrictable')?.checked ?? false;
    const revokable = document.getElementById('Revokable')?.checked ?? false;

    if (supplyAmount <= 0) {
        Swal.fire({ title: '供給量を入力してください。', icon: 'warning' }); return;
    }

    try {
        const signerPubKey = window.SSS.activePublicKey;
        const supply = toAtomicAmount(supplyAmount, divisibility);

        if (supply > MAX_SUPPLY_RAW) {
            Swal.fire({ title: '供給量が上限を超えています。', text: '入力欄のプレースホルダーに表示されている数値までが上限です。', icon: 'warning' });
            return;
        }

        const { defTx, supplyTx } = buildMosaicDefinitionEmbeddedTxs(
            supplyMutable, transferable, restrictable, revokable,
            divisibility, duration, supply, signerPubKey
        );

        const aggregateTx = buildAggregateCompleteTx([defTx, supplyTx], signerPubKey, 0, 100);

        const feeXym = Number(aggregateTx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_mosaic');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

        await signAndAnnounce(aggregateTx);
        Swal.fire({ title: 'モザイク作成を送信しました！', icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[Onclick_mosaic]', e);
        Swal.fire({ title: 'モザイク作成失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// モザイク供給量変更
// ─────────────────────────────────────────────────────────────────────────────

async function mosaic_supply() {
    const mosaicIdHex = document.querySelector('.select_sup')?.value ?? '';
    const changeAmount = Number(document.getElementById('change_Amount')?.value ?? 0);
    const isIncrease = document.getElementById('change_sup')?.checked ?? true;

    if (!mosaicIdHex) {
        Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' }); return;
    }
    if (changeAmount <= 0) {
        Swal.fire({ title: '数量を入力してください。', icon: 'warning' }); return;
    }

    try {
        const moInfo = await getMosaicInfo(mosaicIdHex);
        const div = moInfo.divisibility;
        const delta = toAtomicAmount(changeAmount, div);
        const signerPubKey = window.SSS.activePublicKey;

        const tx = buildMosaicSupplyChangeTx(mosaicIdHex, delta, isIncrease ? 'increase' : 'decrease', signerPubKey);

        const feeXym = Number(tx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_sup');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

        await signAndAnnounce(tx);
        Swal.fire({ title: '供給量変更を送信しました！', icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[mosaic_supply]', e);
        Swal.fire({ title: '供給量変更失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// モザイク回収
// ─────────────────────────────────────────────────────────────────────────────

async function revoke_mosaic(activeAddress) {
    const isAggCheck = document.getElementById('re_agg_check')?.checked ?? false;
    const mosaicIdHex = document.querySelector('.select_r')?.value ?? '';
    const amountRaw = document.getElementById('re_amount')?.value ?? '0';
    const signerPubKey = window.SSS.activePublicKey;

    if (!mosaicIdHex) {
        Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' }); return;
    }

    try {
        if (!isAggCheck) {
            // ─ 単体回収 ─
            const holderAddress = (document.getElementById('holderAddress')?.value ?? '').replace(/-/g, '').replace(/[\s\u3000]/g, '');
            if (!holderAddress) {
                Swal.fire({ title: '回収元アドレスを入力してください。', icon: 'warning' }); return;
            }
            const moInfo = await getMosaicInfo(mosaicIdHex);
            const amount = toAtomicAmount(amountRaw, moInfo.divisibility);

            const tx = buildMosaicRevocationTx(holderAddress, mosaicIdHex, amount, signerPubKey);
            const feeXym = Number(tx.fee.value) / 1_000_000;
            const feeEl = document.getElementById('fee_rev');
            if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

            await signAndAnnounce(tx);
            Swal.fire({ title: 'モザイク回収を送信しました！', icon: 'success' });
        } else {
            // ─ 一括回収（全保有者を API から取得して Aggregate Complete） ─
            const pageNum = document.getElementById('page_num_holder1')?.value ?? 1;
            const res = await fetchJson(new URL(
                `/accounts?mosaicId=${mosaicIdHex}&orderBy=balance&order=desc&pageSize=100&pageNumber=${pageNum}`,
                NODE
            ));

            const innerTxs = [];
            for (const item of (res.data ?? [])) {
                const acc = item.account;
                const mosaic = (acc.mosaics ?? []).find(m => m.id.toUpperCase() === mosaicIdHex.toUpperCase());
                if (!mosaic) continue;
                const holderAddr = hexToAddress(acc.address);
                if (holderAddr === activeAddress) continue; // 自分は除外
                innerTxs.push(buildMosaicRevocationEmbeddedTx(holderAddr, mosaicIdHex, BigInt(mosaic.amount), signerPubKey));
            }

            if (innerTxs.length === 0) {
                Swal.fire({ title: '回収対象がありません。', icon: 'info' }); return;
            }

            const aggregateTx = buildAggregateCompleteTx(innerTxs, signerPubKey, 0, 100);
            const feeXym = Number(aggregateTx.fee.value) / 1_000_000;
            const feeEl = document.getElementById('fee_rev');
            if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

            await signAndAnnounce(aggregateTx);
            Swal.fire({ title: 'モザイク一括回収を送信しました！', icon: 'success' });
        }
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[revoke_mosaic]', e);
        Swal.fire({ title: 'モザイク回収失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// ルートネームスペース登録
// ─────────────────────────────────────────────────────────────────────────────

async function Onclick_Namespace() {
    const namespaceName = (document.getElementById('Namespace')?.value ?? '').trim().toLowerCase();
    const duration = Number(document.getElementById('Duration2')?.value ?? 0);
    const signerPubKey = window.SSS.activePublicKey;

    if (!namespaceName) {
        Swal.fire({ title: 'ネームスペース名を入力してください。', icon: 'warning' }); return;
    }
    if (duration < 86400 || duration > 5256000) {
        Swal.fire({ title: '有効期限が無効です（86400〜5256000 ブロック）', icon: 'warning' }); return;
    }

    try {
        // 既存ネームスペース（更新の場合）の残り有効期間 + 今回の延長分が
        // 現在ブロック高から5,256,000ブロック（約5年）を超えないかチェック
        const nsPath = sdkSymbol.generateNamespacePath(namespaceName);
        const nsHexId = nsPath[nsPath.length - 1].toString(16).toUpperCase();
        let existingEndHeight = null;
        try {
            const nsInfo = await fetchJson(new URL(`/namespaces/${nsHexId}`, NODE));
            existingEndHeight = Number(nsInfo.namespace.endHeight);
        } catch {
            existingEndHeight = null; // 見つからない = 新規登録扱い
        }
        if (existingEndHeight) {
            const chain = await getChainInfo();
            const currentHeight = Number(chain.height);
            // existingEndHeightは猶予期間(GRACE_BLOCK)込みの生値なので、上限側にも同じ猶予期間分を加算して比較する
            const maxAddableBlocks = (5256000 + GRACE_BLOCK) - (existingEndHeight - currentHeight);
            if (duration > maxAddableBlocks) {
                const maxAddableDaysStr = (maxAddableBlocks / 2880).toLocaleString('ja-JP', { maximumFractionDigits: 1 });
                Swal.fire({
                    title: '延長できる期間の上限を超えています',
                    text: `延長できるのはあと最大 ${maxAddableBlocks.toLocaleString()} ブロック（約${maxAddableDaysStr}日）までです（残りの総有効期間は現在から5,256,000ブロック＝約5年を超えられません）。`,
                    icon: 'warning'
                });
                return;
            }
        }

        const tx = buildRootNamespaceTx(namespaceName, duration, signerPubKey);
        const feeXym = Number(tx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_n');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

        await signAndAnnounce(tx);
        Swal.fire({ title: 'ネームスペース登録を送信しました！', icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[Onclick_Namespace]', e);
        Swal.fire({ title: 'ネームスペース登録失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// サブネームスペース登録
// ─────────────────────────────────────────────────────────────────────────────

// ルートNSセレクトを動的生成する関数
async function load_root_namespaces() {
    const area = document.getElementById('rootNamespace_area');
    if (!area) return;
    const addr = window.SSS?.activeAddress;
    if (!addr) {
        area.innerHTML = '<span style="color:#aaa;font-size:12px;">ウォレット未接続</span>';
        return;
    }
    area.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';
    try {
        const res = await fetchJson(new URL(
            `/namespaces?ownerAddress=${addr}&pageSize=100&order=desc`, NODE
        ));
        const namespaces = res.data ?? [];

        if (namespaces.length === 0) {
            area.innerHTML = '<span style="color:#aaa;font-size:12px;">所有ネームスペースなし</span>';
            return;
        }

        // NSフルネームを解決
        const allNsIds = [];
        for (const entry of namespaces) {
            const ns = entry.namespace ?? entry;
            for (const lv of ['level0', 'level1', 'level2']) {
                if (ns[lv]) allNsIds.push(ns[lv]);
            }
        }
        let nsNameMap = {};
        if (allNsIds.length > 0) {
            try {
                const names = await fetchJson(new URL('/namespaces/names', NODE), 'POST',
                    { namespaceIds: [...new Set(allNsIds)] });
                const nameList = Array.isArray(names) ? names : (names.namespaceNames ?? []);
                for (const n of nameList) {
                    nsNameMap[(n.id ?? '').toUpperCase()] = n.name;
                }
            } catch { /* 名前取得失敗は無視 */ }
        }

        const sel = document.createElement('select');
        sel.id = 'rootNamespace';
        sel.style.cssText = 'width:100%;padding:6px;border-radius:6px;font-size:13px;box-sizing:border-box;';
        for (const entry of namespaces) {
            const ns = entry.namespace ?? entry;
            const nsDeepId = (ns.level2 ?? ns.level1 ?? ns.level0 ?? '').toUpperCase();
            const lvParts = ['level0', 'level1', 'level2']
                .map(lv => ns[lv] ? nsNameMap[ns[lv].toUpperCase()] : null)
                .filter(Boolean);
            const fullName = lvParts.join('.');
            if (!fullName) continue;
            const opt = document.createElement('option');
            opt.value = fullName;    // value = "mikun" or "mikun.tomato"
            opt.textContent = fullName;
            sel.appendChild(opt);
        }
        area.innerHTML = '';
        area.appendChild(sel);
    } catch (e) {
        console.error('[load_root_namespaces]', e);
        area.innerHTML = `<span style="color:red;font-size:12px;">エラー: ${escapeHtml(e.message)}</span>`;
    }
}

// エイリアスリンクのネームスペースセレクトを動的生成
async function load_alias_namespaces() {
    const container = document.querySelector('.Namespace_select');
    if (!container) return;
    const addr = window.SSS?.activeAddress;
    if (!addr) {
        container.innerHTML = '<span style="color:#aaa;font-size:12px;">ウォレット未接続</span>';
        return;
    }
    container.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';
    try {
        const res = await fetchJson(new URL(
            `/namespaces?ownerAddress=${addr}&pageSize=100&order=desc`, NODE
        ));
        const namespaces = res.data ?? [];
        if (namespaces.length === 0) {
            container.innerHTML = '<span style="color:#aaa;font-size:12px;">所有ネームスペースなし</span>';
            return;
        }
        const allNsIds = [];
        for (const entry of namespaces) {
            const ns = entry.namespace ?? entry;
            for (const lv of ['level0', 'level1', 'level2']) {
                if (ns[lv]) allNsIds.push(ns[lv]);
            }
        }
        let nsNameMap = {};
        if (allNsIds.length > 0) {
            try {
                const names = await fetchJson(new URL('/namespaces/names', NODE), 'POST',
                    { namespaceIds: [...new Set(allNsIds)] });
                const nameList = Array.isArray(names) ? names : (names.namespaceNames ?? []);
                for (const n of nameList) nsNameMap[(n.id ?? '').toUpperCase()] = n.name;
            } catch { /* 名前取得失敗は無視 */ }
        }
        const sel = document.createElement('select');
        sel.className = 'Form-Item-Input_L alias_ns_select';
        sel.style.cssText = 'width:100%;padding:6px;border-radius:6px;font-size:13px;';
        for (const entry of namespaces) {
            const ns = entry.namespace ?? entry;
            const lvParts = ['level0', 'level1', 'level2']
                .map(lv => ns[lv] ? nsNameMap[ns[lv].toUpperCase()] : null)
                .filter(Boolean);
            const fullName = lvParts.join('.');
            if (!fullName) continue;
            const opt = document.createElement('option');
            opt.value = fullName;
            opt.textContent = fullName;
            sel.appendChild(opt);
        }
        container.innerHTML = '';
        container.appendChild(sel);
    } catch (e) {
        console.error('[load_alias_namespaces]', e);
        container.innerHTML = `<span style="color:red;font-size:12px;">エラー: ${escapeHtml(e.message)}</span>`;
    }
}

async function Onclick_subNamespace() {
    const subName = (document.getElementById('subNamespace')?.value ?? '').trim().toLowerCase();
    // rootNamespace_area内のselectのvalue（フルネーム: "mikun" or "mikun.tomato"）
    const parentFullName = (document.getElementById('rootNamespace')?.value ?? '').trim().toLowerCase();
    const signerPubKey = window.SSS.activePublicKey;

    if (!subName || !parentFullName) {
        Swal.fire({ title: 'ネームスペース名を入力してください。', icon: 'warning' }); return;
    }

    try {
        // generateNamespacePathで親NSのIDを生成（APIクエリ不要）
        const parentPath = sdkSymbol.generateNamespacePath(parentFullName);
        const parentIdBigInt = parentPath[parentPath.length - 1];
        const parentIdHex = parentIdBigInt.toString(16).toUpperCase();

        // APIで親NSが実在するか確認
        const nsInfo = await fetchJson(new URL(`/namespaces/${parentIdHex}`, NODE));
        if (!nsInfo.namespace) {
            Swal.fire({ title: '親ネームスペースが見つかりません。', icon: 'warning' }); return;
        }

        const tx = buildSubNamespaceTx(subName, parentIdHex, signerPubKey);
        const feeXym = Number(tx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_sn');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

        await signAndAnnounce(tx);
        Swal.fire({ title: 'サブネームスペース登録を送信しました！', icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[Onclick_subNamespace]', e);
        Swal.fire({ title: 'サブネームスペース登録失敗', text: e.message, icon: 'error' });
    }
}


// ─────────────────────────────────────────────────────────────────────────────
// エイリアスリンク
// ─────────────────────────────────────────────────────────────────────────────

async function alias_type_change() {
    const typeVal = document.getElementById('alias_type')?.value ?? '0';
    const area = document.getElementById('alias_input_area');
    if (!area) return;
    const addr = window.SSS?.activeAddress;

    if (typeVal === '0' || typeVal === '2') {
        // ── アドレス: 自分のアドレスを自動入力 ──
        area.innerHTML = `<input type="text" class="Form-Item-Input_L" id="alias_address"
            value="${addr ?? ''}" placeholder="${addr ?? ''}" />`;
    } else {
        // ── モザイク: 自身が作成したモザイクをセレクト表示 ──
        area.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';
        try {
            const res = await fetchJson(new URL(
                `/mosaics?ownerAddress=${addr}&pageSize=100`, NODE
            ));
            const mosaics = res.data ?? [];
            if (mosaics.length === 0) {
                area.innerHTML = '<span style="color:#aaa;font-size:12px;">作成済みモザイクなし</span>';
                return;
            }
            // モザイク名を一括取得
            const ids = mosaics.map(m => m.mosaic?.id ?? m.id);
            let nameMap = {};
            try {
                const namesRes = await getMosaicsNames(ids);
                for (const entry of (namesRes ?? [])) {
                    const n = entry.names?.[0];
                    nameMap[(entry.mosaicId ?? '').toUpperCase()] =
                        (n && typeof n === 'object') ? n.name : (n ?? null);
                }
            } catch { /* 名前取得失敗は無視 */ }

            const sel = document.createElement('select');
            sel.className = 'Form-Item-Input_L select_alias_mosaic';
            for (const entry of mosaics) {
                const mosaicId = (entry.mosaic?.id ?? entry.id ?? '').toUpperCase();
                const name = nameMap[mosaicId] ?? null;
                const opt = document.createElement('option');
                opt.value = mosaicId;
                opt.textContent = name ? `${name} (${mosaicId})` : mosaicId;
                sel.appendChild(opt);
            }
            area.innerHTML = '';
            area.appendChild(sel);
        } catch (e) {
            console.error('[alias_type_change]', e);
            area.innerHTML = `<span style="color:red;font-size:12px;">エラー: ${escapeHtml(e.message)}</span>`;
        }
    }
}

async function alias_Link() {
    const typeVal  = document.getElementById('alias_type')?.value ?? '0';
    const isAddress = typeVal === '0' || typeVal === '2';
    const action   = (typeVal === '0' || typeVal === '1') ? 'link' : 'unlink';
    const nsName = (document.querySelector('.Namespace_select select')?.value
                  ?? document.querySelector('.Namespace_select option:first-child')?.value
                  ?? '').trim().toLowerCase();
    const signerPubKey = window.SSS.activePublicKey;

    if (!nsName) {
        Swal.fire({ title: 'ネームスペース名を入力してください。', icon: 'warning' }); return;
    }

    try {
        // NS名からIDを生成してRestAPIで確認 (06_namespace.md 方式)
        const nsPath = sdkSymbol.generateNamespacePath(nsName);
        const nsHexId = nsPath[nsPath.length - 1].toString(16).toUpperCase();
        const nsInfo = await fetchJson(new URL(`/namespaces/${nsHexId}`, NODE));
        if (!nsInfo.namespace) {
            Swal.fire({ title: 'ネームスペースが見つかりません。', icon: 'warning' }); return;
        }
        // nsPath[last]はBigIntのまま使用
        const nsBigInt = nsPath[nsPath.length - 1];

        let tx;
        if (isAddress) {
            const address = (document.getElementById('alias_address')?.value ?? '').trim();
            if (!address) {
                Swal.fire({ title: 'アドレスを入力してください。', icon: 'warning' }); return;
            }
            tx = buildAddressAliasTx(action, nsBigInt, address, signerPubKey);
        } else {
            const mosaicIdHex = document.querySelector('.select_alias_mosaic')?.value ?? '';
            if (!mosaicIdHex) {
                Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' }); return;
            }
            tx = buildMosaicAliasTx(action, nsBigInt, BigInt('0x' + mosaicIdHex), signerPubKey);
        }

        const feeXym = Number(tx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_L');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

        await signAndAnnounce(tx);
        Swal.fire({ title: `エイリアスリンク（${action}）を送信しました！`, icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[alias_Link]', e);
        Swal.fire({ title: 'エイリアスリンク失敗', text: e.message, icon: 'error' });

    }
}

// ─────────────────────────────────────────────────────────────────────────────
// メタデータ 登録 / 更新
// ─────────────────────────────────────────────────────────────────────────────

async function Metadata(activeAddress) {
    const metaKeyStr = (document.querySelector('.select_Meta_key')?.value ?? document.getElementById('Meta_key')?.value ?? '').trim();
    const metaValue = (document.getElementById('Meta_value')?.value ?? '').trim();
    const metaType = Number(document.getElementById('Meta_type')?.value ?? -1); // -1=未選択, 0=Account, 1=Mosaic, 2=NS
    const signerPubKey = window.SSS.activePublicKey;

    // 「新規入力」選択時（空文字）はランダムなキーワードから自動生成
    const effectiveKeyStr = metaKeyStr || Math.random().toString(36).slice(2);

    if (!metaValue) {
        Swal.fire({ title: 'メタデータ値を入力してください。', icon: 'warning' }); return;
    }

    try {
        const key = sdkSymbol.metadataGenerateKey(effectiveKeyStr);
        const newValue = new TextEncoder().encode(metaValue);

        // 既存のメタデータを取得して差分計算
        const params = { targetAddress: activeAddress, scopedMetadataKey: key.toString(16).toUpperCase(), pageSize: 1 };
        let oldValue = null;
        try {
            const existRes = await fetchJson(new URL(`/metadata?${new URLSearchParams(params)}`, NODE));
            if (existRes.data && existRes.data.length > 0) {
                oldValue = sdkCore.utils.hexToUint8(existRes.data[0].metadataEntry.value);
            }
        } catch { }

        let innerTx;
        if (metaType === 0) {
            // Account Metadata
            innerTx = buildAccountMetadataEmbeddedTx(activeAddress, key, newValue, oldValue, signerPubKey);
        } else if (metaType === 1) {
            // Mosaic Metadata
            const mosaicIdHex = document.querySelector('.select_Meta_mosaic')?.value ?? '';
            if (!mosaicIdHex) {
                Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' }); return;
            }
            innerTx = buildMosaicMetadataEmbeddedTx(activeAddress, mosaicIdHex, key, newValue, oldValue, signerPubKey);
        } else {
            // Namespace Metadata
            const nsIdHex = document.querySelector('.select_Meta_ns')?.value ?? '';
            if (!nsIdHex) {
                Swal.fire({ title: 'ネームスペースを選択してください。', icon: 'warning' }); return;
            }
            innerTx = buildNamespaceMetadataEmbeddedTx(activeAddress, nsIdHex, key, newValue, oldValue, signerPubKey);
        }

        const aggregateTx = buildAggregateCompleteTx([innerTx], signerPubKey, 0, 100);
        const feeXym = Number(aggregateTx.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_Meta');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

        await signAndAnnounce(aggregateTx);
        Swal.fire({ title: 'メタデータ登録を送信しました！', icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[Metadata]', e);
        Swal.fire({ title: 'メタデータ登録失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// マルチシグアカウント作成
// ─────────────────────────────────────────────────────────────────────────────

// 内部ステート: 追加予定の連署者アドレス一覧
const _msigAddList = [];
// 内部ステート: 削除予定の連署者アドレス一覧
const _msigRemoveList = [];

/** add-button の初期化（1回だけ呼ぶ） */
function initMsigAddButton() {
    const addBtn = document.getElementById('add-button');
    if (!addBtn || addBtn._msigInited) return;
    addBtn._msigInited = true;

    addBtn.addEventListener('click', () => {
        const input = document.getElementById('input-text');
        const val = (input?.value ?? '').trim();
        if (!val) { Swal.fire({ title: 'アドレスを入力してください。', icon: 'warning' }); return; }

        // 重複チェック
        if (cosigList.includes(val)) {
            Swal.fire({ title: '既に追加されています。', icon: 'info' }); return;
        }
        cosigList.push(val);
        if (input) input.value = '';

        // display-containerに表示
        const container = document.getElementById('display-container');
        if (container) {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px;font-family:monospace;';
            row.dataset.address = val;

            const span = document.createElement('span');
            span.style.cssText = 'flex:1;word-break:break-all;';
            span.textContent = val;

            const delBtn = document.createElement('button');
            delBtn.textContent = '🗑️';
            delBtn.style.cssText = 'border:none;background:none;cursor:pointer;font-size:14px;';
            delBtn.addEventListener('click', () => {
                const idx = cosigList.indexOf(val);
                if (idx >= 0) cosigList.splice(idx, 1);
                row.remove();
            });

            row.appendChild(span);
            row.appendChild(delBtn);
            container.appendChild(row);
        }
    });

    // Enterキーでも追加
    const input = document.getElementById('input-text');
    if (input && !input._msigEnterInited) {
        input._msigEnterInited = true;
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') document.getElementById('add-button')?.click();
        });
    }
}

/**
 * HashLock TX が confirm されるまでポーリングで待つ
 * Phase 1: 30秒以内に unconfirmed（メモリプール）に到達するか確認
 *          → 未到達の場合: onRetry コールバックで再アナウンスしてリトライ（1回のみ）
 *          → リトライ後も未到達: エラー
 * Phase 2: unconfirmed 到達後、最大 300秒 confirmed になるまで待機
 * @param {string} hashHex     - HashLock TX のハッシュ (hex)
 * @param {Function} onRetry   - Phase1失敗時に呼ぶ再アナウンス関数 (async)
 */
async function waitForHashLockConfirmed(hashHex, onRetry = null) {
    const node = window.ventus_NODE;
    if (!node) throw new Error('NODE not initialized');

    // ── Phase 1: unconfirmed/confirmed チェック（90秒・2秒間隔）────────────
    // ノードが TX を受理してから mempool に反映するまで遅延があるため 90 秒確保
    const tryPhase1 = async () => {
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
            try {
                const res = await fetch(new URL(`/transactions/confirmed/${hashHex}`, node));
                if (res.ok) return 'confirmed';
            } catch {}
            try {
                const res = await fetch(new URL(`/transactions/unconfirmed/${hashHex}`, node));
                if (res.ok) return 'mempool';
            } catch {}
            await new Promise(r => setTimeout(r, 2_000));
        }
        return 'not_found';
    };

    let phase1Result = await tryPhase1();

    if (phase1Result === 'confirmed') return;

    if (phase1Result === 'not_found' && onRetry) {
        // ── 1回だけリトライ: 再アナウンスして再チェック ────────────────────
        console.warn('[waitForHashLockConfirmed] Phase1 未到達 → 再アナウンスしてリトライ');
        try {
            await onRetry();
        } catch (e) {
            console.error('[waitForHashLockConfirmed] 再アナウンス失敗:', e);
        }
        phase1Result = await tryPhase1();
    }

    if (phase1Result === 'confirmed') return;

    if (phase1Result === 'not_found') {
        throw new Error(
            'HashLock TX がメモリプールに到達しませんでした。\n' +
            'ページをリロードすると自動的に再送されます。'
        );
    }

    // phase1Result === 'mempool' → Phase 2へ
    // ── Phase 2: confirmed チェック（最大 300秒・5秒間隔）─────────────────
    const confirmedDeadline = Date.now() + 300_000;
    while (Date.now() < confirmedDeadline) {
        try {
            const res = await fetch(new URL(`/transactions/confirmed/${hashHex}`, node));
            if (res.ok) return; // confirmed!
        } catch {}
        await new Promise(r => setTimeout(r, 5_000));
    }
    throw new Error('HashLock の承認タイムアウト（300秒）。ページをリロードすると自動的に再送されます。');
}

/**
 * HashLock に必要な XYM 残高（10 XYM）があるか確認する
 * @param {string} address - 起案者のアドレス
 * @throws {Error} 残高不足の場合
 */
async function checkHashLockBalance(address) {
    try {
        const acctInfo = await getAccountInfo(address);
        const mosaics = acctInfo?.mosaics ?? [];
        const xymMosaic = mosaics.find(m => m.id.toUpperCase() === XYM_ID.toUpperCase());
        const xymBalance = xymMosaic ? Number(xymMosaic.amount) : 0;
        const REQUIRED = 10_000_000; // HashLock: 10 XYM 固定
        if (xymBalance < REQUIRED) {
            const bal = (xymBalance / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 6 });
            throw new Error(
                `HashLock に必要な 10 XYM が不足しています。\n` +
                `現在の残高: ${bal} XYM\n` +
                (networkType === 152
                    ? `フォーセット(https://testnet.symbol.tools/)でXYMを補充してください。`
                    : `XYM残高を補充してから再度お試しください。`)
            );
        }
    } catch (e) {
        // 自分で投げたエラーはそのまま再throw
        if (e.message?.includes('HashLock')) throw e;
        // アカウント情報取得失敗は警告のみ（ブロックしない）
        console.warn('[checkHashLockBalance] 残高確認失敗（スキップ）:', e.message);
    }
}

async function Msig_account(activeAddress) {
    const signerPubKey = window.SSS.activePublicKey;

    // cosigList: add-buttonで追加されたアドレス一覧
    // deleteList: 削除ボタンで選択されたアドレス一覧
    const addAddresses = [...cosigList];
    const removeAddresses = [...deleteList];

    // ── デバッグ: 入力値確認 ──────────────────────────────────────────────
    const derivedAddress = publicKeyToAddress(signerPubKey);
    console.log('[Msig_account] activeAddress:', activeAddress);
    console.log('[Msig_account] signerPubKey:', signerPubKey);
    console.log('[Msig_account] derived addr from pubKey:', derivedAddress);
    console.log('[Msig_account] addr match:', activeAddress === derivedAddress);
    console.log('[Msig_account] addAddresses:', JSON.stringify(addAddresses));
    console.log('[Msig_account] removeAddresses:', JSON.stringify(removeAddresses));
    console.log('[Msig_account] network:', networkType === 104 ? 'mainnet' : 'testnet', '(', networkType, ')');

    // ── バリデーション: 自分自身を連署者に追加していないか確認 ────────────
    if (addAddresses.includes(activeAddress) || addAddresses.includes(derivedAddress)) {
        Swal.fire({ title: 'エラー', text: '自分自身を連署者に追加することはできません。', icon: 'error' });
        return;
    }

    if (addAddresses.length === 0 && removeAddresses.length === 0) {
        Swal.fire({ title: '連署者を追加または削除してください。', icon: 'warning' }); return;
    }

    let minApprovalDelta, minRemovalDelta;
    if (msigIsEditMode) {
        // 既存マルチシグ編集: delta_sig/delta_del_sigの値 - 現在値
        const newApproval = Number(document.getElementById('delta_sig')?.value ?? _currentMinApproval);
        const newRemoval  = Number(document.getElementById('delta_del_sig')?.value ?? _currentMinRemoval);
        minApprovalDelta = newApproval - _currentMinApproval;
        minRemovalDelta  = newRemoval  - _currentMinRemoval;
    } else {
        // 新規マルチシグ設定: min_sig/min_del_sigの値がそのままdelta
        minApprovalDelta = Number(document.getElementById('min_sig')?.value ?? 1);
        minRemovalDelta  = Number(document.getElementById('min_del_sig')?.value ?? 1);
    }

    try {
        // ── 編集モード: マルチシグ本体の公開鍵を取得 ────────────────────────
        // ・inner TX の signer = 変更対象マルチシグアカウント（TBC7GNV...）の pubKey
        // ・outer AggregateBonded signer = SSS active（起案者連署者 TALC4BP...）の pubKey
        // 参照: 09_multisig.md 9.5節
        let innerTxPubKey = signerPubKey; // デフォルト: 新規設定時は自分自身
        if (msigIsEditMode && _msigTargetAddress) {
            try {
                const msigAcct = await getAccountInfo(_msigTargetAddress);
                innerTxPubKey = msigAcct.publicKey;
                console.log('[Msig_account] edit mode innerTxPubKey:', innerTxPubKey, 'for', _msigTargetAddress);
            } catch (e) {
                throw new Error('マルチシグアカウントの公開鍵取得に失敗しました: ' + e.message);
            }
        }

        const innerTx = buildMultisigModificationEmbeddedTx(
            minApprovalDelta, minRemovalDelta, addAddresses, removeAddresses, innerTxPubKey
        );

        // ── cosigCount の決定 ────────────────────────────────────────────────
        // 編集モード: 既存の連署者が承認に必要な数 (_currentMinApproval)
        // 新規設定:   追加する連署者の数 (addAddresses.length)
        const cosigCount = msigIsEditMode
            ? Math.max(_currentMinApproval, 1)
            : addAddresses.length;

        // ── Bonded先署名フロー ──────────────────────────────────────────
        // ① HashLock 残高確認（10 XYM 必要）
        await checkHashLockBalance(activeAddress);
        // ② AggregateBonded を先に署名（SSS ダイアログ1回目）
        // outer signer = signerPubKey (SSS active = 起案者の連署者)
        const aggregateBonded = buildAggregateBondedTx([innerTx], signerPubKey, cosigCount, 100);

        const feeXym = Number(aggregateBonded.fee.value) / 1_000_000;
        const feeEl = document.getElementById('fee_Msig');
        if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM（+ HashLock 10 XYM）</p>`;

        const { payload: bondedSignedPayload, hash: bondedHashHex } = await signOnly(aggregateBonded);
        // SSS が1回目ダイアログを完全に閉じるまで少し待つ（2秒 = 競合防止）
        await new Promise(r => setTimeout(r, 2000));
        // signed payload を sessionStorage に保存（リロード後も残る）
        sessionStorage.setItem('_pendingBondedPayload', bondedSignedPayload);

        // ② HashLock を署名してannounce（signOnly でSSSのhashを確実に取得 → announce）
        const hashLockTx = buildHashLockTx(bondedHashHex, signerPubKey, XYM_ID);
        const { payload: hashLockPayload, hash: hashLockTxHash } = await signOnly(hashLockTx);
        await announceTransaction(hashLockPayload);

        Swal.fire({ title: 'Hash Lock 送信済み', text: 'ブロックチェーンの承認を待っています...', icon: 'info', timer: 5000, showConfirmButton: false });

        // ③ confirm をポーリング待機
        await waitForHashLockConfirmed(hashLockTxHash, () => announceTransaction(hashLockPayload));

        // ④ sessionStorage から Bonded payload を取り出して announce（署名不要）
        const storedPayload = sessionStorage.getItem('_pendingBondedPayload');
        if (!storedPayload) throw new Error('Bonded TX のペイロードが見つかりません');
        console.log('[Msig_account] Bonded TX announce → /transactions/partial hash:', bondedHashHex);
        await announceTransaction(storedPayload, true);
        sessionStorage.removeItem('_pendingBondedPayload');

        // ⑤ Partial pool に届いたか確認（3秒後にポーリング）
        await new Promise(r => setTimeout(r, 3000));
        try {
            const partialCheck = await fetch(new URL(`/transactions/partial/${bondedHashHex}`, NODE));
            if (partialCheck.ok) {
                console.log('[Msig_account] ✅ Bonded TX が Partial プールに届きました！');
            } else {
                console.warn('[Msig_account] ⚠️ Bonded TX が Partial プールに見つかりません（伝播遅延の可能性）');
            }
        } catch (e) {
            console.warn('[Msig_account] Partial pool 確認エラー:', e.message);
        }

        Swal.fire({ title: 'マルチシグアカウント設定を送信しました！', text: '連署者の署名を待っています。', icon: 'success' });
    } catch (e) {
        console.error('[Msig_account]', e);
        Swal.fire({ title: 'マルチシグアカウント作成失敗', text: e.message, icon: 'error' });
    }
}


// ─────────────────────────────────────────────────────────────────────────────
// マルチシグアカウントからの転送
// ─────────────────────────────────────────────────────────────────────────────

async function handleSSS_multisig(activeAddress) {
    // モーダル内のセレクトから値を取得
    const multisigAddr = document.querySelector('.select_msig_send')?.value ?? '';
    const toAddress = (document.getElementById('multisig_to')?.value ?? '').replace(/[^A-Za-z2-7]/g, '').toUpperCase();
    const mosaicIdHex = document.querySelector('.select_m_msig')?.value ?? '';
    const amountRaw = document.getElementById('multisig_amount')?.value ?? '0';
    const message = document.getElementById('multisig_message2')?.value ?? '';
    const signerPubKey = window.SSS.activePublicKey;

    if (!multisigAddr) {
        Swal.fire({ title: '送信元マルチシグアカウントを選択してください。', icon: 'warning' }); return;
    }
    if (!toAddress) {
        Swal.fire({ title: '宛先アドレスを入力してください。', icon: 'warning' }); return;
    }
    if (!mosaicIdHex) {
        Swal.fire({ title: 'モザイクを選択してください。', icon: 'warning' }); return;
    }
    if (byteLengthUTF8(message) > 1023) {
        Swal.fire({ title: `メッセージが${byteLengthUTF8(message)}バイト。1023バイト以下にしてください。` }); return;
    }

    try {
        const { moInfo } = await getMosaicInfoCached(mosaicIdHex);
        const amount = toAtomicAmount(amountRaw, moInfo.divisibility);

        // マルチシグアカウントの公開鍵と minApproval を取得
        let msigPubKey = signerPubKey;
        let minApproval = 2; // デフォルトは Bonded 扱い（安全側）
        try {
            // 公開鍵取得
            const acctRes = await fetch(new URL('/accounts/' + multisigAddr, NODE));
            const acctJson = await acctRes.json();
            const fetchedKey = acctJson.account?.publicKey ?? '';
            if (fetchedKey && !/^0+$/.test(fetchedKey)) msigPubKey = fetchedKey;
            // minApproval は /account/{addr}/multisig エンドポイントで取得
            const msigRes = await fetch(new URL('/account/' + multisigAddr + '/multisig', NODE));
            const msigJson = await msigRes.json();
            minApproval = msigJson.multisig?.minApproval ?? minApproval;
            console.log('[handleSSS_multisig] minApproval:', minApproval);
        } catch (e) {
            console.warn('[handleSSS_multisig] account fetch failed', e);
        }

        const innerTx = buildEmbeddedTransferTx(toAddress, mosaicIdHex, amount, message, msigPubKey);

        if (minApproval <= 1) {
            // ── 1-of-N: Aggregate Complete（HashLock不要） ──────────
            const aggregateComplete = buildAggregateCompleteTx([innerTx], signerPubKey, 1, 100);
            const feeXym = Number(aggregateComplete.fee.value) / 1_000_000;
            const feeEl = document.getElementById('fee_multisig');
            if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM</p>`;

            await signAndAnnounce(aggregateComplete);
            Swal.fire({ title: 'マルチシグ転送を送信しました！', icon: 'success' });

        } else {
            // ── 2-of-N以上: Aggregate Bonded（HashLock必要） ──────────
            const aggregateBonded = buildAggregateBondedTx([innerTx], signerPubKey, 1, 100);
            const feeXym = Number(aggregateBonded.fee.value) / 1_000_000;
            const feeEl = document.getElementById('fee_multisig');
            if (feeEl) feeEl.innerHTML = `<p style="font-size:20px;color:blue;">手数料　 ${feeXym.toLocaleString(undefined, { maximumFractionDigits: 6 })} XYM（+ HashLock 10 XYM）</p>`;

            // ── Bonded先署名フロー ──────────────────────────────────────────
            // ① HashLock 残高確認（10 XYM 必要）
            await checkHashLockBalance(activeAddress);
            // ② AggregateBonded を先に署名（SSS ダイアログ1回目）
            const { payload: bondedSignedPayload, hash: bondedHashHex } = await signOnly(aggregateBonded);
            // SSS が1回目ダイアログを完全に閉じるまで少し待つ（2秒 = 競合防止）
            await new Promise(r => setTimeout(r, 2000));
            sessionStorage.setItem('_pendingBondedPayload', bondedSignedPayload);

            // ② HashLock を署名してannounce（signOnly でSSSのhashを確実に取得 → announce）
            const hashLockTx = buildHashLockTx(bondedHashHex, signerPubKey, XYM_ID);
            const { payload: hashLockPayload, hash: hashLockTxHash } = await signOnly(hashLockTx);
            await announceTransaction(hashLockPayload);

            Swal.fire({ title: 'Hash Lock 送信済み', text: 'ブロックチェーンの承認を待っています...', icon: 'info', timer: 5000, showConfirmButton: false });

            // ③ confirm をポーリング待機
            await waitForHashLockConfirmed(hashLockTxHash, () => announceTransaction(hashLockPayload));

            // ④ sessionStorage から Bonded payload を announce（署名不要）
            const storedPayload = sessionStorage.getItem('_pendingBondedPayload');
            if (!storedPayload) throw new Error('Bonded TX のペイロードが見つかりません');
            await announceTransaction(storedPayload, true);
            sessionStorage.removeItem('_pendingBondedPayload');

            Swal.fire({ title: 'マルチシグ転送を送信しました！', text: '連署者の署名を待っています。', icon: 'success' });
        }
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[handleSSS_multisig]', e);
        Swal.fire({ title: 'マルチシグ転送失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// 開発者への寄付
// ─────────────────────────────────────────────────────────────────────────────

async function handleSSS_dona(activeAddress) {
    // v2互換: メインネットの寄付先アドレスは固定、テストネットは自己アドレス
    const DONA_ADDRESS = networkType === 104
        ? 'NBOGLHXSI7FDRAO2CMZV5PQZ5UHZ3IED67ULPSY'  // 開発者 (mainnet)
        : activeAddress;                               // テストネットは自分に送信（テスト用）

    const amountRaw = document.getElementById('dona_amount')?.value ?? '0';
    const message = document.getElementById('dona_message')?.value ?? 'Donation from Ventus Wallet';

    if (Number(amountRaw) <= 0) {
        Swal.fire({ title: '数量を入力してください。', icon: 'warning' }); return;
    }

    try {
        const amount = toAtomicAmount(amountRaw, 6); // XYM は divisibility=6
        const tx = buildTransferTx(DONA_ADDRESS, XYM_ID, amount, message, window.SSS.activePublicKey);
        await signAndAnnounce(tx);
        document.getElementById('js-popup_dona')?.classList.remove('is-show'); // 承認後にリロードしないので、ここで閉じる
        Swal.fire({ title: 'ご支援ありがとうございます！🎉', icon: 'success' });
    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[handleSSS_dona]', e);
        Swal.fire({ title: '送信失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// ワンクリックハーベスティング（委任設定 v3）
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSSS_harvest(activeAddress) {
    // ノード入力値を取得
    const nodeHost = document.getElementById('node')?.value?.trim();
    if (!nodeHost) {
        Swal.fire({ title: 'ノードを入力してください', icon: 'warning' }); return;
    }

    const targetNode = nodeHost.startsWith('http') ? nodeHost : `https://${nodeHost}:3001`;

    try {
        // ② ノード情報取得（nodePublicKey・ネットワーク確認）
        let nodeInfoJson;
        try {
            const r = await fetch(new URL('/node/info', targetNode));
            nodeInfoJson = await r.json();
        } catch (e) {
            throw new Error(`ノード情報の取得に失敗しました: ${e.message}`);
        }
        const nodePubKeyHex  = nodeInfoJson.nodePublicKey;
        const nodeNetworkId  = nodeInfoJson.networkIdentifier; // 104 or 152
        if (!nodePubKeyHex) throw new Error('ノードの公開鍵が取得できませんでした');
        if (nodeNetworkId !== networkType) {
            Swal.fire({ title: 'ネットワークタイプが異なります', text: '別のノードを選択してください', icon: 'error' });
            return;
        }

        // ③ アカウント情報取得（supplementalPublicKeys でキーリンク済か確認）
        const accountInfo = await getAccountInfo(activeAddress);
        if (!accountInfo) throw new Error('アカウント情報が取得できませんでした');

        // Importance チェック（v2 互換: 10,000 XYM 以上保有 + 約12時間経過が必要）
        const importance = Number(accountInfo.importance ?? 0) / 78429286;
        if (importance <= 0) {
            Swal.fire({
                title: 'インポータンスが無効です',
                text: 'アカウントに 10,000 XYM 以上を保有し、約12時間経つとインポータンスが有効になります。',
                icon: 'warning',
            });
            return;
        }

        const supplKeys = accountInfo.supplementalPublicKeys ?? {};

        const signerPubKey = window.SSS.activePublicKey;
        const innerTxs     = [];

        // ④ リモートアカウント・VRF アカウントを新規生成
        const remoteKeyPair = new sdkSymbol.KeyPair(sdkCore.PrivateKey.random());
        const vrfKeyPair    = new sdkSymbol.KeyPair(sdkCore.PrivateKey.random());

        // LinkAction: 1 = Link, 0 = Unlink
        const LINK   = 1;
        const UNLINK = 0;

        // ⑤ 既存キーを Unlink（委任先ノード変更時に必要）
        if (supplKeys.linked?.publicKey) {
            innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
                new sdkSymbol.descriptors.AccountKeyLinkTransactionV1Descriptor(
                    new sdkCore.PublicKey(supplKeys.linked.publicKey), UNLINK
                ), signerPubKey
            ));
        }
        if (supplKeys.vrf?.publicKey) {
            innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
                new sdkSymbol.descriptors.VrfKeyLinkTransactionV1Descriptor(
                    new sdkCore.PublicKey(supplKeys.vrf.publicKey), UNLINK
                ), signerPubKey
            ));
        }
        if (supplKeys.node?.publicKey) {
            innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
                new sdkSymbol.descriptors.NodeKeyLinkTransactionV1Descriptor(
                    new sdkCore.PublicKey(supplKeys.node.publicKey), UNLINK
                ), signerPubKey
            ));
        }

        // ⑥ 新しいキーを Link
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.AccountKeyLinkTransactionV1Descriptor(
                remoteKeyPair.publicKey, LINK
            ), signerPubKey
        ));
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.VrfKeyLinkTransactionV1Descriptor(
                vrfKeyPair.publicKey, LINK
            ), signerPubKey
        ));
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.NodeKeyLinkTransactionV1Descriptor(
                new sdkCore.PublicKey(nodePubKeyHex), LINK
            ), signerPubKey
        ));

        // ⑦ PersistentDelegationRequest（Transfer with 0xFE marker）
        // MessageEncoder.encodePersistentHarvestingDelegation を使用
        const msgEncoder   = new sdkSymbol.MessageEncoder(remoteKeyPair.privateKey);
        const persistentMsg = msgEncoder.encodePersistentHarvestingDelegation(
            new sdkCore.PublicKey(nodePubKeyHex),
            remoteKeyPair,
            vrfKeyPair
        );
        const nodeAddress = facade.network.publicKeyToAddress(
            new sdkCore.PublicKey(nodePubKeyHex)
        );
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.TransferTransactionV1Descriptor(
                nodeAddress.toString(), [], persistentMsg
            ), signerPubKey
        ));

        // ⑧ AggregateComplete として署名・アナウンス
        const aggregateTx = buildAggregateCompleteTx(innerTxs, signerPubKey, 0, 100);
        const feeXym = Number(aggregateTx.fee.value) / 1_000_000;
        console.log(`[handleSSS_harvest] txs: ${innerTxs.length}, fee: ${feeXym} XYM`);

        await signAndAnnounce(aggregateTx);
        Swal.fire({ title: '委任設定を送信しました！', text: 'ハーベスト開始まで少し時間がかかります。', icon: 'success' });

    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[handleSSS_harvest]', e);
        Swal.fire({ title: '委任設定失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// マルチシグアカウント（1-of-1）のハーベスト委任設定
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ハーベスト設定モーダルの「対象アカウント」セレクトを初期化する。
 * - SSS のアクティブアドレスを常に最新から取得する（ポップアップ開時に再実行されるため）
 * - SSS 自身が 1-of-N マルチシグ本体の場合は警告を表示する
 * - 連署者の場合は、配下の minApproval=1 のマルチシグアカウントを候補に追加する
 * @param {string} [_activeAddress] - 省略時は window.SSS.activeAddress を使用
 */
export async function loadHarvestMsigSelect(_activeAddress) {
    const container = document.getElementById('harvest_target_select_area');
    if (!container) return;

    // SSS のアクティブアドレスを常に最新から取得
    const activeAddress = _activeAddress ?? window.SSS?.activeAddress;
    if (!activeAddress) {
        container.innerHTML = '<span style="color:#e53e3e;font-size:12px;">⚠️ SSS 未接続</span>';
        return;
    }

    container.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';

    // ── SSS 自身がマルチシグアカウントかどうかを確認 ─────────────────────
    // マルチシグ本体は自分で署名できないため、連署者アカウントで接続が必要
    try {
        const selfRes = await fetch(new URL('/account/' + activeAddress + '/multisig', NODE));
        const selfJson = await selfRes.json();
        const selfInfo = selfJson.multisig;
        const isSelfMsig = (selfInfo?.cosignatoryAddresses?.length ?? 0) > 0;

        if (isSelfMsig) {
            // SSS 自身がマルチシグ本体 → 連署者アカウントで接続するよう案内
            container.innerHTML =
                '<span style="color:#d97706;font-size:12px;">' +
                '⚠️ この SSS アカウントはマルチシグ本体です。<br>' +
                'ハーベスト設定は <b>連署者アカウント</b> で SSS 接続して行ってください。' +
                '</span>';
            return;
        }

        // ── 連署者として管理しているマルチシグアカウントを取得 ──────────────
        const candidates = [
            { addr: activeAddress, label: `自分のアカウント（${activeAddress.slice(0, 8)}...）`, minApproval: 0 }
        ];

        const msigAddrsRaw = selfInfo?.multisigAddresses ?? [];
        console.log('[loadHarvestMsigSelect] multisigAddresses raw:', JSON.stringify(msigAddrsRaw));

        const msigAddrs = msigAddrsRaw.map(
            a => (typeof a === 'string' && a.length === 48) ? hexToAddress(a) : a
        );
        console.log('[loadHarvestMsigSelect] multisigAddresses converted:', JSON.stringify(msigAddrs));

        for (const addr of msigAddrs) {
            try {
                const mRes = await fetch(new URL('/account/' + addr + '/multisig', NODE));
                const mJson = await mRes.json();
                const minApproval = mJson.multisig?.minApproval ?? 99;
                console.log(`[loadHarvestMsigSelect] ${addr} minApproval:`, minApproval);
                if (minApproval <= 1) {
                    const numCosig = mJson.multisig?.cosignatoryAddresses?.length ?? 1;
                    candidates.push({
                        addr,
                        label: `🏦 マルチシグ 1-of-${numCosig}（${addr.slice(0, 8)}...）`,
                        minApproval,
                    });
                }
            } catch (e) {
                console.warn('[loadHarvestMsigSelect] inner fetch failed for', addr, e.message);
            }
        }

        // セレクトボックスを生成
        const sel = document.createElement('select');
        sel.id = 'harvest_target_select';
        sel.style.cssText = 'width:100%;padding:6px 10px;border-radius:8px;border:1.5px solid #a78bfa;font-size:13px;background:#fff;margin-top:4px;';
        for (const c of candidates) {
            const opt = document.createElement('option');
            opt.value = c.addr;
            opt.dataset.minApproval = c.minApproval;
            opt.textContent = c.label;
            sel.appendChild(opt);
        }
        container.innerHTML = '';
        container.appendChild(sel);
        console.log('[loadHarvestMsigSelect] candidates:', candidates.map(c => c.label));

    } catch (e) {
        console.warn('[loadHarvestMsigSelect] fetch failed:', e.message);
        // フォールバック: 自分のアカウントだけ表示
        const sel = document.createElement('select');
        sel.id = 'harvest_target_select';
        sel.style.cssText = 'width:100%;padding:6px 10px;border-radius:8px;border:1.5px solid #a78bfa;font-size:13px;background:#fff;margin-top:4px;';
        const opt = document.createElement('option');
        opt.value = activeAddress;
        opt.textContent = `自分のアカウント（${activeAddress.slice(0, 8)}...）`;
        sel.appendChild(opt);
        container.innerHTML = '';
        container.appendChild(sel);
    }
}

/**
 * マルチシグアカウント（1-of-1）のハーベスト委任設定を送信する。
 * 内部 TX の signer をマルチシグアカウントの pubKey に差し替え、
 * AggregateComplete として SSS（連署者）が署名してアナウンスする。
 * @param {string} activeAddress - SSS のアクティブアドレス（連署者）
 */
export async function handleSSS_harvest_msig(activeAddress) {
    // ノード入力値を取得
    const nodeHost = document.getElementById('node')?.value?.trim();
    if (!nodeHost) {
        Swal.fire({ title: 'ノードを入力してください', icon: 'warning' }); return;
    }
    const targetNode = nodeHost.startsWith('http') ? nodeHost : `https://${nodeHost}:3001`;

    // 対象アカウントを取得
    const sel = document.getElementById('harvest_target_select');
    const harvestTargetAddr = sel?.value ?? activeAddress;
    const isMsig = harvestTargetAddr !== activeAddress;

    try {
        // ── ① ノード情報取得 ──────────────────────────────────────────────
        let nodeInfoJson;
        try {
            const r = await fetch(new URL('/node/info', targetNode));
            nodeInfoJson = await r.json();
        } catch (e) {
            throw new Error(`ノード情報の取得に失敗しました: ${e.message}`);
        }
        const nodePubKeyHex = nodeInfoJson.nodePublicKey;
        const nodeNetworkId = nodeInfoJson.networkIdentifier;
        if (!nodePubKeyHex) throw new Error('ノードの公開鍵が取得できませんでした');
        if (nodeNetworkId !== networkType) {
            Swal.fire({ title: 'ネットワークタイプが異なります', text: '別のノードを選択してください', icon: 'error' });
            return;
        }

        // ── ② 対象アカウント情報取得 ─────────────────────────────────────
        const accountInfo = await getAccountInfo(harvestTargetAddr);
        if (!accountInfo) throw new Error('アカウント情報が取得できませんでした');

        // マルチシグの場合は minApproval を確認（1-of-N のみ許可）
        if (isMsig) {
            const msigRes = await fetch(new URL('/account/' + harvestTargetAddr + '/multisig', NODE));
            const msigJson = await msigRes.json();
            const minApproval = msigJson.multisig?.minApproval ?? 99;
            if (minApproval > 1) {
                Swal.fire({
                    title: 'このマルチシグには対応していません',
                    text: '1-of-N（最小承認数=1）のマルチシグアカウントのみ対応しています。',
                    icon: 'warning',
                });
                return;
            }
        }

        // インポータンスチェック（対象アカウント側で確認）
        const importance = Number(accountInfo.importance ?? 0) / 78429286;
        if (importance <= 0) {
            Swal.fire({
                title: 'インポータンスが無効です',
                text: `${isMsig ? 'マルチシグアカウント' : 'アカウント'}に 10,000 XYM 以上を保有し、約12時間経つとインポータンスが有効になります。`,
                icon: 'warning',
            });
            return;
        }

        // ── ③ inner TX の signer 公開鍵を決定 ──────────────────────────
        // 通常: SSS activePublicKey / マルチシグ: マルチシグアカウントの pubKey
        const outerSignerPubKey = window.SSS.activePublicKey;  // outer（AggregateComplete）signer
        let innerSignerPubKeyHex = outerSignerPubKey;          // デフォルトは自分
        if (isMsig) {
            const acctRes = await fetch(new URL('/accounts/' + harvestTargetAddr, NODE));
            const acctJson = await acctRes.json();
            const fetchedKey = acctJson.account?.publicKey ?? '';
            if (fetchedKey && !/^0+$/.test(fetchedKey)) {
                innerSignerPubKeyHex = fetchedKey;
            } else {
                throw new Error('マルチシグアカウントの公開鍵が取得できませんでした');
            }
            console.log('[handleSSS_harvest_msig] msigPubKey:', innerSignerPubKeyHex);
        }

        const supplKeys = accountInfo.supplementalPublicKeys ?? {};
        const innerTxs  = [];

        // ── ④ リモートアカウント・VRF アカウントを新規生成 ───────────────
        const remoteKeyPair = new sdkSymbol.KeyPair(sdkCore.PrivateKey.random());
        const vrfKeyPair    = new sdkSymbol.KeyPair(sdkCore.PrivateKey.random());
        const LINK   = 1;
        const UNLINK = 0;

        // ── ⑤ 既存キーを Unlink（委任先ノード変更時に必要）────────────────
        if (supplKeys.linked?.publicKey) {
            innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
                new sdkSymbol.descriptors.AccountKeyLinkTransactionV1Descriptor(
                    new sdkCore.PublicKey(supplKeys.linked.publicKey), UNLINK
                ), innerSignerPubKeyHex
            ));
        }
        if (supplKeys.vrf?.publicKey) {
            innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
                new sdkSymbol.descriptors.VrfKeyLinkTransactionV1Descriptor(
                    new sdkCore.PublicKey(supplKeys.vrf.publicKey), UNLINK
                ), innerSignerPubKeyHex
            ));
        }
        if (supplKeys.node?.publicKey) {
            innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
                new sdkSymbol.descriptors.NodeKeyLinkTransactionV1Descriptor(
                    new sdkCore.PublicKey(supplKeys.node.publicKey), UNLINK
                ), innerSignerPubKeyHex
            ));
        }

        // ── ⑥ 新しいキーを Link ──────────────────────────────────────────
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.AccountKeyLinkTransactionV1Descriptor(
                remoteKeyPair.publicKey, LINK
            ), innerSignerPubKeyHex
        ));
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.VrfKeyLinkTransactionV1Descriptor(
                vrfKeyPair.publicKey, LINK
            ), innerSignerPubKeyHex
        ));
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.NodeKeyLinkTransactionV1Descriptor(
                new sdkCore.PublicKey(nodePubKeyHex), LINK
            ), innerSignerPubKeyHex
        ));

        // ── ⑦ PersistentDelegationRequest ──────────────────────────────
        const msgEncoder    = new sdkSymbol.MessageEncoder(remoteKeyPair.privateKey);
        const persistentMsg = msgEncoder.encodePersistentHarvestingDelegation(
            new sdkCore.PublicKey(nodePubKeyHex),
            remoteKeyPair,
            vrfKeyPair
        );
        const nodeAddress = facade.network.publicKeyToAddress(new sdkCore.PublicKey(nodePubKeyHex));
        innerTxs.push(facade.createEmbeddedTransactionFromTypedDescriptor(
            new sdkSymbol.descriptors.TransferTransactionV1Descriptor(
                nodeAddress.toString(), [], persistentMsg
            ), innerSignerPubKeyHex
        ));

        // ── ⑧ AggregateComplete として署名・アナウンス ──────────────────
        // cosigCount: マルチシグの場合は連署者（SSS active）が1名いるため 1、通常は 0
        const cosigCount = isMsig ? 1 : 0;
        const aggregateTx = buildAggregateCompleteTx(innerTxs, outerSignerPubKey, cosigCount, 100);
        const feeXym = Number(aggregateTx.fee.value) / 1_000_000;
        console.log(`[handleSSS_harvest_msig] txs: ${innerTxs.length}, cosigCount: ${cosigCount}, fee: ${feeXym} XYM, target: ${harvestTargetAddr}`);

        await signAndAnnounce(aggregateTx);
        Swal.fire({
            title: '委任設定を送信しました！',
            text: `${isMsig ? 'マルチシグアカウントの' : ''}ハーベスト開始まで少し時間がかかります。`,
            icon: 'success'
        });

    } catch (e) {
        if (e?.name === 'UserRejected') return; // 自分でやめたので、何も出さない
        console.error('[handleSSS_harvest_msig]', e);
        Swal.fire({ title: '委任設定失敗', text: e.message, icon: 'error' });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// エントリポイント
// ─────────────────────────────────────────────────────────────────────────────

// SSSWindow リスナーを最初に登録しておく
// （main() 内の await loadSDK() 中に SSSWindow が発火することがあるため）
let _sssWindowCaught = false;
let _sdkReady = false; // loadSDK + initNetwork 完了フラグ

window.addEventListener('SSSWindow', async () => {
    console.log('[SSSWindow] SSS ready!');
    _sssWindowCaught = true;
    if (_sdkReady) {
        // SDK 初期化済み → アカウントだけ初期化
        await initAccountAndUI();
    }
    // SDK 未初期化の場合は main() 内の activeAddress チェックが通るので何もしない
    // （main() が最後まで走る）
}, { once: true });

main();


// =============================================================================
// マルチシグ送信モーダル: 送信元アカウント選択 & モザイク選択
// =============================================================================

export async function loadMsigSendModal() {
    const cosignerAddr = window.SSS?.activeAddress;
    if (!cosignerAddr) return;

    const addrContainer = document.querySelector('.multisig_address_select');
    const mosaicContainer = document.querySelector('.multisig_mosaic_select');
    if (!addrContainer) return;

    addrContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';
    if (mosaicContainer) mosaicContainer.innerHTML = '';

    let multisigAddresses = [];
    try {
        const graph = await getMsigGraph(cosignerAddr);
        console.log('[loadMsigSendModal] graph:', JSON.stringify(graph));
        const seen = new Set();
        seen.add(cosignerAddr);
        for (const entry of (graph ?? [])) {
            for (const msigEntry of (entry.multisigEntries ?? [])) {
                const msig = msigEntry.multisig ?? msigEntry;
                // accountAddress フィールドがある場合
                const rawAcct = msig.accountAddress ?? msig.account;
                if (rawAcct && typeof rawAcct === 'string') {
                    const addr = rawAcct.length === 48 ? hexToAddress(rawAcct) : rawAcct;
                    if (!seen.has(addr)) { seen.add(addr); multisigAddresses.push(addr); }
                }
                // multisigAddresses (さらに上の先祖) も収集
                for (const raw of (msig.multisigAddresses ?? [])) {
                    const addr = (typeof raw === 'string' && raw.length === 48) ? hexToAddress(raw) : raw;
                    if (!seen.has(addr)) { seen.add(addr); multisigAddresses.push(addr); }
                }
            }
        }
    } catch (e) {
        console.warn('[loadMsigSendModal] graph fetch failed, fallback to /multisig', e);
    }

    if (multisigAddresses.length === 0) {
        try {
            const res = await fetch(new URL('/account/' + cosignerAddr + '/multisig', NODE));
            const json = await res.json();
            multisigAddresses = (json.multisig?.multisigAddresses ?? []).map(
                a => (typeof a === 'string' && a.length === 48) ? hexToAddress(a) : a
            );
        } catch (e) {
            console.warn('[loadMsigSendModal] multisig fallback failed', e);
        }
    }

    if (multisigAddresses.length === 0) {
        addrContainer.innerHTML =
            '<span style="color:#e53e3e;font-size:12px;">⚠️ 操作可能なマルチシグアカウントが見つかりません</span>';
        return;
    }

    const sel = document.createElement('select');
    sel.className = 'select_msig_send msig-send-input';
    sel.style.cssText = 'width:100%;padding:8px 12px;border-radius:8px;border:1.5px solid #c4b5fd;font-size:13px;background:#fff;';
    multisigAddresses.forEach(addr => {
        const opt = document.createElement('option');
        opt.value = addr;
        opt.title = addr;
        opt.textContent = addr.slice(0, 14) + '...' + addr.slice(-8);
        sel.appendChild(opt);
    });
    addrContainer.innerHTML = '';
    addrContainer.appendChild(sel);

    const addrHint = document.createElement('div');
    addrHint.style.cssText = 'font-size:10px;color:#888;margin-top:3px;word-break:break-all;';
    addrHint.textContent = sel.value;
    addrContainer.appendChild(addrHint);
    sel.addEventListener('change', () => { addrHint.textContent = sel.value; });

    // minApproval に応じてUIを切り替えるヘルパー
    async function _updateMsigSendUI(addr) {
        try {
            const res = await fetch(new URL('/account/' + addr + '/multisig', NODE));
            const json = await res.json();
            const minApp = json.multisig?.minApproval ?? 2;
            const feeNotice = document.querySelector('.msig-send-fee-notice');
            const subtitle  = document.querySelector('.msig-send-subtitle');
            if (minApp <= 1) {
                // 1-of-N: Complete → HashLock 不要
                if (feeNotice) feeNotice.style.display = 'none';
                if (subtitle)  subtitle.textContent = 'AggregateComplete トランザクション';
            } else {
                // 2-of-N以上: Bonded → HashLock 必要
                if (feeNotice) feeNotice.style.display = '';
                if (subtitle)  subtitle.textContent = 'AggregateBonded トランザクション';
            }
        } catch { /* 取得失敗時はデフォルト表示のまま */ }
    }

    await _updateMsigSendUI(sel.value);

    await _loadMsigSendMosaics(sel.value, mosaicContainer);
    sel.addEventListener('change', async () => {
        await _updateMsigSendUI(sel.value);
        await _loadMsigSendMosaics(sel.value, mosaicContainer);
    });
}

async function _loadMsigSendMosaics(targetAddr, mosaicContainer) {
    if (!mosaicContainer) return;
    mosaicContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';

    const hoyu = document.getElementById('multisig_hoyu-ryo');
    const kigen = document.getElementById('multisig_kigen-gire');
    if (hoyu) hoyu.textContent = '';
    if (kigen) kigen.textContent = '';

    try {
        const res = await fetch(new URL('/accounts/' + targetAddr, NODE));
        const json = await res.json();
        const mosaics = json.account?.mosaics ?? [];

        if (mosaics.length === 0) {
            mosaicContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">保有モザイクなし</span>';
            return;
        }

        const mosaicIds = mosaics.map(m => m.id);
        let nameMap = {};
        try {
            const namesRes = await getMosaicsNames(mosaicIds);
            for (const entry of (namesRes ?? [])) {
                const n = entry.names?.[0];
                nameMap[entry.mosaicId.toUpperCase()] = (n && typeof n === 'object') ? n.name : (n ?? null);
            }
        } catch { }

        const options = [];
        for (const m of mosaics) {
            let div = 0;
            try { const moInfo = await getMosaicInfo(m.id); div = moInfo.divisibility; } catch { }
            const name = nameMap[m.id.toUpperCase()] ?? m.id;
            options.push({ id: m.id, name, amount: Number(m.amount), div });
        }
        options.sort((a, b) => {
            if (a.name.includes('symbol.xym')) return -1;
            if (b.name.includes('symbol.xym')) return 1;
            return a.name < b.name ? -1 : 1;
        });

        const sel = document.createElement('select');
        sel.className = 'select_m_msig msig-send-input';
        sel.style.cssText = 'width:100%;padding:8px 12px;border-radius:8px;border:1.5px solid #c4b5fd;font-size:13px;background:#fff;';
        for (const o of options) {
            const opt = document.createElement('option');
            opt.value = o.id;
            opt.dataset.div = o.div;
            opt.dataset.amount = o.amount;
            opt.textContent = (o.name !== o.id) ? o.name : (o.id.slice(0, 16) + '...');
            sel.appendChild(opt);
        }
        mosaicContainer.innerHTML = '';
        mosaicContainer.appendChild(sel);

        const updateBalance = (selectedOpt) => {
            const div = Number(selectedOpt.dataset.div ?? 0);
            const amt = Number(selectedOpt.dataset.amount ?? 0);
            const disp = (amt / Math.pow(10, div)).toLocaleString(undefined, { maximumFractionDigits: div });
            const amtInput = document.getElementById('multisig_amount');
            if (amtInput) amtInput.placeholder = div > 0 ? '0.' + '0'.repeat(div) : '0';
            if (hoyu) hoyu.textContent = '保有量: ' + disp + '　';
        };
        if (sel.options.length > 0) updateBalance(sel.options[0]);
        sel.addEventListener('change', () => { updateBalance(sel.options[sel.selectedIndex]); });

    } catch (e) {
        console.error('[_loadMsigSendMosaics]', e);
        mosaicContainer.innerHTML = '<span style="color:#e53e3e;font-size:12px;">モザイク取得失敗</span>';
    }
}

// =============================================================================
// アカウント種別バッジ表示
// =============================================================================

async function updateMsigBadge(addr) {
    const badgeEl = document.getElementById('multisig_account');
    console.log('[updateMsigBadge] START el:', badgeEl, 'addr:', addr);
    if (!badgeEl) { console.error('[updateMsigBadge] #multisig_account not found!'); return; }

    // すぐに「確認中」を表示してデバッグ
    badgeEl.style.minHeight = '24px';
    badgeEl.innerHTML = '<span style="font-size:11px;color:#888;">⏳ アカウント種別確認中...</span>';

    const BASE = 'display:inline-block;padding:3px 10px;border-radius:20px;font-size:12px;font-weight:bold;margin:4px 0;';
    const STYLES = {
        msig:    BASE + 'background:linear-gradient(90deg,#818cf8,#c084fc);color:#fff;',
        cosig:   BASE + 'background:linear-gradient(90deg,#22d3ee,#818cf8);color:#fff;',
        both:    BASE + 'background:linear-gradient(90deg,#06b6d4,#a855f7);color:#fff;',
        normal:  BASE + 'background:#e5e7eb;color:#6b7280;',
    };

    let data = null;
    try {
        data = await getMultisigAccountInfo(addr);
        console.log('[updateMsigBadge] data:', JSON.stringify(data));
    } catch (e) {
        console.warn('[updateMsigBadge] fetch failed (probably 404 = 非マルチシグ):', e.message);
    }

    if (addr !== window.SSS?.activeAddress) return; // 待つ間にアカウントが切り替わった

    const msig    = data?.multisig;
    const isMsig  = (msig?.cosignatoryAddresses?.length ?? 0) > 0;
    const isCosig = (msig?.multisigAddresses?.length    ?? 0) > 0;

    console.log('[updateMsigBadge] isMsig:', isMsig, 'isCosig:', isCosig);

    if (isMsig && isCosig) {
        badgeEl.innerHTML = `<span style="${STYLES.both}">🏦 マルチシグ ／ 🔐 連署者</span>`;
    } else if (isMsig) {
        const minAp  = msig.minApproval ?? 0;
        const numCos = msig.cosignatoryAddresses?.length ?? 0;
        badgeEl.innerHTML = `<span style="${STYLES.msig}">🏦 マルチシグ（${escapeHtml(minAp)} of ${numCos}）</span>`;
    } else if (isCosig) {
        const numMsig = msig.multisigAddresses?.length ?? 0;
        badgeEl.innerHTML = `<span style="${STYLES.cosig}">🔐 連署者（${numMsig}件管理）</span>`;
    } else {
        badgeEl.innerHTML = `<span style="${STYLES.normal}">👤 通常アカウント</span>`;
    }
}


// =============================================================================
// マルチシグ設定パネル: アカウント選択 & コサイナー管理
// =============================================================================

// 連署者アドレスリスト（モジュールスコープで管理）
const cosigList = [];
const deleteList = [];
let msigIsEditMode = false;
let _currentMinApproval = 0;
let _currentMinRemoval = 0;
let _msigTargetAddress = '';

export async function loadMsigPanelInfo() {
    const cosignerAddr = window.SSS?.activeAddress;
    if (!cosignerAddr) return;

    cosigList.length = 0;
    deleteList.length = 0;
    _msigTargetAddress = '';

    // add-buttonハンドラを登録
    initMsigAddButton();

    const node = window.ventus_NODE;
    if (!node) return;

    let multisigAddresses = [];
    try {
        const res = await fetch(new URL('/account/' + cosignerAddr + '/multisig', node));
        const json = await res.json();
        multisigAddresses = (json.multisig?.multisigAddresses ?? []).map(
            a => a.length === 48 ? hexToAddress(a) : a
        );
    } catch (e) {
        console.warn('[loadMsigPanelInfo] fetch failed', e);
    }

    const addrSel = document.querySelector('.multisig_address_select_2');
    if (addrSel) {
        if (multisigAddresses.length === 0) {
            addrSel.innerHTML = `<span class="msig-addr-text">${escapeHtml(cosignerAddr)}</span>`;
            _msigTargetAddress = cosignerAddr;
        } else {
            const allCandidates = [cosignerAddr, ...multisigAddresses];
            const sel = document.createElement('select');
            sel.id = 'msig-target-select';
            sel.className = 'msig-target-select';
            allCandidates.forEach((a, i) => {
                const opt = document.createElement('option');
                opt.value = a;
                opt.textContent = i === 0 ? `自分のアカウント（${a.slice(0, 8)}...）`
                    : `マルチシグ: ${a.slice(0, 8)}...`;
                sel.appendChild(opt);
            });
            addrSel.innerHTML = '';
            addrSel.appendChild(sel);
            _msigTargetAddress = allCandidates[0];
            sel.addEventListener('change', async () => {
                _msigTargetAddress = sel.value;
                await _loadMsigTargetInfo(_msigTargetAddress, node);
            });
        }
    }

    await _loadMsigTargetInfo(_msigTargetAddress, node);
}

async function _loadMsigTargetInfo(targetAddr, node) {
    cosigList.length = 0;
    deleteList.length = 0;

    const defaultDiv = document.getElementById('default_account');
    const rensyoDiv = document.getElementById('rensyosya');
    const deleteDiv = document.getElementById('delete-container');
    const displayCont = document.getElementById('display-container');
    const addSection = document.getElementById('msig-add-section');
    const deltaSection = document.getElementById('msig-delta-section');
    const newSection = document.getElementById('msig-new-section');

    if (defaultDiv) defaultDiv.innerHTML = '';
    if (rensyoDiv) rensyoDiv.innerHTML = '';
    if (deleteDiv) deleteDiv.innerHTML = '';
    if (displayCont) displayCont.innerHTML = '';

    try {
        const res = await fetch(new URL('/account/' + targetAddr + '/multisig', node));
        const json = await res.json();
        const info = json.multisig;

        if (info && (info.minApproval > 0 || info.minRemoval > 0)) {
            msigIsEditMode = true;
            _currentMinApproval = info.minApproval ?? 0;
            _currentMinRemoval = info.minRemoval ?? 0;

            if (defaultDiv) {
                defaultDiv.innerHTML =
                    `<div class="msig-status-badge">マルチシグ設定済み</div>` +
                    `<div class="msig-status-vals">最小承認: <b>${escapeHtml(_currentMinApproval)}</b> / 最小削除: <b>${escapeHtml(_currentMinRemoval)}</b></div>`;
            }

            if (rensyoDiv) {
                rensyoDiv.innerHTML = '<div class="msig-section-label">現在の連署者</div>';
                for (const rawAddr of (info.cosignatoryAddresses ?? [])) {
                    const displayAddr = rawAddr.length === 48 ? hexToAddress(rawAddr) : rawAddr;
                    const item = document.createElement('div');
                    item.className = 'msig-cosig-card';
                    item.dataset.addr = displayAddr;
                    item.innerHTML =
                        `<span class="msig-cosig-addr">${escapeHtml(displayAddr)}</span>` +
                        `<button class="msig-del-btn">削除予定</button>`;
                    item.querySelector('.msig-del-btn').addEventListener('click', () => {
                        if (deleteList.includes(displayAddr)) return;
                        deleteList.push(displayAddr);
                        item.classList.add('msig-cosig-queued');
                        item.querySelector('.msig-del-btn').disabled = true;
                        _renderDeleteQueue();
                    });
                    rensyoDiv.appendChild(item);
                }
            }

            if (deleteDiv) {
                deleteDiv.innerHTML = '<div class="msig-section-label" id="delete-label" style="display:none">削除予定</div>';
            }

            const buildAbsSelect = (id, currentVal) => {
                const sel = document.getElementById(id);
                if (!sel) return;
                sel.innerHTML = '';
                for (let i = 0; i <= 25; i++) {
                    const opt = document.createElement('option');
                    opt.value = String(i);
                    opt.textContent = String(i);
                    if (i === currentVal) opt.selected = true;
                    sel.appendChild(opt);
                }
            };
            buildAbsSelect('delta_sig', _currentMinApproval);
            buildAbsSelect('delta_del_sig', _currentMinRemoval);

            if (addSection) addSection.style.display = 'block';
            if (deltaSection) deltaSection.style.display = 'block';
            if (newSection) newSection.style.display = 'none';
        } else {
            msigIsEditMode = false;
            if (defaultDiv) defaultDiv.innerHTML = '<div class="msig-status-badge new">通常アカウント（マルチシグ未設定）</div>';
            if (addSection) addSection.style.display = 'block';
            if (deltaSection) deltaSection.style.display = 'none';
            if (newSection) newSection.style.display = 'block';
        }
    } catch (e) {
        console.warn('[_loadMsigTargetInfo]', e);
        msigIsEditMode = false;
        if (addSection) addSection.style.display = 'block';
        if (newSection) newSection.style.display = 'block';
        if (deltaSection) deltaSection.style.display = 'none';
    }
}

function _renderDeleteQueue() {
    const deleteDiv = document.getElementById('delete-container');
    const label = document.getElementById('delete-label');
    if (!deleteDiv) return;
    [...deleteDiv.querySelectorAll('.msig-delete-item')].forEach(el => el.remove());
    if (label) label.style.display = deleteList.length > 0 ? 'block' : 'none';
    deleteList.forEach(addr => {
        const item = document.createElement('div');
        item.className = 'msig-delete-item';
        item.innerHTML =
            `<span class="msig-cosig-addr del">${escapeHtml(addr)}</span>` +
            `<button class="msig-undo-btn">取り消し</button>`;
        item.querySelector('.msig-undo-btn').addEventListener('click', () => {
            const idx = deleteList.indexOf(addr);
            if (idx !== -1) deleteList.splice(idx, 1);
            item.remove();
            if (label) label.style.display = deleteList.length > 0 ? 'block' : 'none';
            const rensyoDiv = document.getElementById('rensyosya');
            if (rensyoDiv) {
                rensyoDiv.querySelectorAll('.msig-cosig-card').forEach(card => {
                    if (card.dataset.addr === addr) {
                        card.classList.remove('msig-cosig-queued');
                        card.querySelector('.msig-del-btn').disabled = false;
                    }
                });
            }
        });
        deleteDiv.appendChild(item);
    });
}

// =============================================================================
// パーシャルトランザクション
// =============================================================================

export async function initPartialTxes(addr) {
    const container = document.getElementById('partial-tx-list');
    if (!container) return;
    container.innerHTML = '';
    try {
        const data = await searchPartialTransactions({ address: addr, pageSize: 25 });
        const txes = data?.data ?? [];
        if (txes.length === 0) {
            container.innerHTML = '<div style="color:#aaa;font-size:12px;padding:8px;">署名待ちトランザクションなし</div>';
            return;
        }
        for (const tx of txes) {
            const hash = tx.meta?.hash;
            if (!isTxHash(hash)) continue;
            const item = document.createElement('div');
            item.className = 'partial-tx-item';
            item.innerHTML =
                `<div class="partial-tx-hash">${hash.slice(0, 16)}...</div>` +
                `<button class="partial-tx-sign-btn" onclick="window._signPartialTx('${hash}')">署名</button>`;
            container.appendChild(item);
        }
    } catch (e) {
        console.warn('[initPartialTxes]', e);
    }
}

// =============================================================================
// ページ選択・テーブル再描画 (v3/fetch版)
// =============================================================================

// トランザクション履歴ページ切り替え
function select_Page() {
    const pageNum = Number(document.getElementById('page_num1')?.value ?? 1);
    const addr = window.SSS?.activeAddress;
    if (addr) showTransactions(addr, pageNum);
}

// モザイク一覧ページ切り替え
async function select_Page_mosa1() {
    const pageNum = Number(document.getElementById('page_num_mosa1')?.value ?? 1);
    const addr = window.SSS?.activeAddress;
    if (!addr) return;

    const msTbl = document.getElementById('ms_table');
    if (msTbl) msTbl.innerHTML = '<span style="color:#aaa;font-size:13px;">読み込み中...</span>';

    try {
        const chainInfo = await getChainInfo();
        const currentHeight = Number(chainInfo.height);
        const currentBlock = await getBlockByHeight(currentHeight);
        const currentTs = Number(currentBlock.timestamp);

        // 自分が発行（所有者）のモザイクを取得
        const data = await fetchJson(new URL(
            `/mosaics?ownerAddress=${addr}&pageNumber=${pageNum}&pageSize=50&order=desc`, NODE
        ));
        const mosaics = data.data ?? [];
        if (!msTbl) return;

        // モザイクIDリスト → 名前解決 (/namespaces/mosaic/names を使用)
        const mosaicIds = mosaics.map(m => (m.mosaic ?? m).id ?? '').filter(Boolean);
        let nameMap = {}; // mosaicId.upper -> nsName
        if (mosaicIds.length > 0) {
            try {
                const namesData = await getMosaicsNames(mosaicIds);
                for (const n of (namesData ?? [])) {
                    // names[0] はオブジェクト {name:"..."} または文字列
                    const raw = (n.names ?? [])[0];
                    const resolved = raw ? (typeof raw === 'object' ? raw.name : raw) : null;
                    if (resolved) nameMap[(n.mosaicId ?? '').toUpperCase()] = resolved;
                }
            } catch {}
        }

        // アカウント保有量マップ（実際の残高）
        let holdingsMap = {}; // mosaicId.upper -> amount(string)
        try {
            const accData = await getAccountInfo(addr);
            for (const mo of (accData?.mosaics ?? [])) {
                holdingsMap[mo.id.toUpperCase()] = mo.amount;
            }
        } catch {}

        // テーブル構築
        const tbl = document.createElement('table');
        tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:11px;';
        const tblBody = document.createElement('tbody');

        const headers = ['モザイクID','ネームスペース名','供給量','残高','有効期限','ステータス','可分性','制限可','供給量可変','転送可','回収可'];
        const hdr = document.createElement('tr');
        headers.forEach(h => {
            const th = document.createElement('th');
            th.textContent = h;
            th.style.cssText = 'background:#0a5;color:#fff;padding:5px 6px;text-align:center;white-space:nowrap;';
            hdr.appendChild(th);
        });
        tblBody.appendChild(hdr);

        mosaics.forEach((mEntry, idx) => {
            const m = mEntry.mosaic ?? mEntry;
            const mId = (m.id ?? '').toUpperCase();
            const nsName = nameMap[mId] || 'N/A';
            const supply = Number(BigInt(m.supply ?? 0));
            const div = m.divisibility ?? 0;
            const supplyDisp = (supply / Math.pow(10, div)).toLocaleString();

            // 実際のアカウント保有量を使用（保有していない場合は 0）
            const heldAmt = BigInt(holdingsMap[mId] ?? 0);
            const balanceDisp = (Number(heldAmt) / Math.pow(10, div)).toLocaleString();

            // 有効期限
            const dur = Number(m.duration ?? 0);
            const startH = Number(m.startHeight ?? 0);
            let expiryStr = '--- 無期限 ---';
            let isExpired = false;
            if (dur > 0) {
                const endH = startH + dur;
                const remainBlocks = endH - currentHeight;
                isExpired = remainBlocks < 0;
                const expiryMs = (epochAdjustment * 1000) + (currentTs + remainBlocks * 30000);
                const d = new Date(expiryMs);
                expiryStr = `${String(d.getFullYear()).slice(2)}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
            }
            const statusDot = isExpired ? '🔴' : '🟢';
            const dot = v => v ? '🟢' : '❌';

            const flags = m.flags ?? 0;
            // Symbol mosaic flags: bit0=supplyMutable, bit1=transferable, bit2=restrictable, bit3=revokable
            const supplyMutable  = !!(flags & 1);
            const transferable   = !!(flags & 2);
            const restrictable   = !!(flags & 4);
            const revokable      = !!(flags & 8);

            const row = document.createElement('tr');
            row.style.cssText = idx % 2 === 0 ? 'background:#e8f8f0;' : 'background:#fff;';
            const cells = [
                { text: mId, mono: true, small: true },
                { text: nsName },
                { text: supplyDisp, right: true },
                { text: balanceDisp, right: true },
                { text: expiryStr, center: true },
                { html: statusDot, center: true },
                { text: String(div), center: true },
                { html: dot(restrictable), center: true },
                { html: dot(supplyMutable), center: true },
                { html: dot(transferable), center: true },
                { html: dot(revokable), center: true },
            ];
            cells.forEach(({ text, html, mono, small, center, right }) => {
                const td = document.createElement('td');
                td.style.cssText = `padding:4px 6px;border-bottom:1px solid #cde;text-align:${right ? 'right' : center ? 'center' : 'left'};${mono ? 'font-family:monospace;' : ''}${small ? 'font-size:10px;word-break:break-all;' : ''}`;
                if (html) td.textContent = html;
                else td.textContent = text ?? '';
                row.appendChild(td);
            });
            tblBody.appendChild(row);
        });

        tbl.appendChild(tblBody);
        msTbl.innerHTML = '';
        msTbl.appendChild(tbl);
    } catch (e) {
        console.error('[select_Page_mosa1]', e);
        if (msTbl) msTbl.innerHTML = `<span style="color:red;">エラー: ${escapeHtml(e.message)}</span>`;
    }
}

// ネームスペース一覧ページ切り替え (v3版)
async function select_Page_namespace() {
    const pageNum = Number(document.getElementById('page_num_namespace')?.value ?? 1);
    const addr = window.SSS?.activeAddress;
    if (!addr) return;

    const nsTbl = document.getElementById('ns_table');
    if (nsTbl) nsTbl.innerHTML = '<span style="color:#aaa;font-size:13px;">読み込み中...</span>';
    const nsSel = document.querySelector('.Namespace_select');
    if (nsSel) nsSel.innerHTML = '';

    try {
        const chainInfo = await getChainInfo();
        const currentHeight = Number(chainInfo.height);
        const currentBlock = await getBlockByHeight(currentHeight);
        const currentTs = Number(currentBlock.timestamp);

        const data = await fetchJson(new URL(
            `/namespaces?ownerAddress=${addr}&pageNumber=${pageNum}&pageSize=50&order=desc`, NODE
        ));
        const namespaces = data.data ?? [];

        if (!nsTbl) return;

        // ── 全 NS の名前解決 ──
        const allNsIds = [];
        for (const nsEntry of namespaces) {
            const ns = nsEntry.namespace ?? nsEntry;
            for (const lv of ['level0','level1','level2']) {
                const id = ns[lv];
                if (id) allNsIds.push(id);
            }
        }
        let nsNameMap = {};
        if (allNsIds.length > 0) {
            try {
                const names = await fetchJson(new URL('/namespaces/names', NODE), 'POST', { namespaceIds: [...new Set(allNsIds)] });
                // Symbol REST v3 は配列直接 or {namespaceNames:[...]} の両方ありうる
                const nameList = Array.isArray(names) ? names : (names.namespaceNames ?? []);
                for (const n of nameList) {
                    nsNameMap[(n.id ?? '').toUpperCase()] = n.name;
                }
            } catch {}
        }

        // ── テーブル構築 ──
        const tbl = document.createElement('table');
        tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;';
        const tblBody = document.createElement('tbody');

        // ヘッダー
        const hdr = document.createElement('tr');
        ['ネームスペース名','ネームスペースID','有効期限','ステータス','タイプ','🔗リンク🔗'].forEach(h => {
            const th = document.createElement('th');
            th.textContent = h;
            th.style.cssText = 'background:#0a5;color:#fff;padding:6px 8px;text-align:center;white-space:nowrap;';
            hdr.appendChild(th);
        });
        tblBody.appendChild(hdr);

        namespaces.forEach((nsEntry, idx) => {
            const ns = nsEntry.namespace ?? nsEntry;
            const rawEndH = Number(ns.endHeight ?? 0);
            // REST APIが返すendHeightには猶予期間(GRACE_BLOCK)が最初から加算されているため、
            // 実際に無効化される「有効期限」はここからGRACE_BLOCK分を差し引いた時点になる
            const endH = (rawEndH !== 0 && rawEndH < 99_999_999) ? rawEndH - GRACE_BLOCK : rawEndH;
            const remainBlocks = endH - currentHeight;
            // 有効期限
            let expiryStr = '----------------';
            if (endH !== 0 && endH < 99_999_999) {
                const expiryMs = (epochAdjustment * 1000) + (currentTs + remainBlocks * 30000);
                const d = new Date(expiryMs);
                expiryStr = `${String(d.getFullYear()).slice(2)}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
            }
            // NS名: level0 + level1 + level2 を "." で結合
            // level0/1/2 のleaf名を順に結合してフルパスを組み立てる
            const lvParts = ['level0','level1','level2']
                .map(lv => ns[lv] ? nsNameMap[(ns[lv]).toUpperCase()] : null)
                .filter(Boolean);
            const nsFullName = lvParts.join('.');
            // ネームスペースIDは最深レベルのID（サブNSなら level1/2）
            const nsDeepId = (ns.level2 ?? ns.level1 ?? ns.level0 ?? '').toUpperCase();
            const nsId = nsDeepId;
            // ステータス: 有効=緑, 期限切れ=赤
            const isExpired = endH !== 0 && endH < 99_999_999 && remainBlocks < 0;
            const statusDot = isExpired
                ? '<span style="color:red;font-size:16px;">🔴</span>'
                : '<span style="color:#00b050;font-size:16px;">🟢</span>';
            // タイプ & リンク
            const alias = ns.alias ?? {};
            let aliasType = '', aliasLink = '';
            if (alias.type === 1) {
                aliasType = 'Mosaic';
                aliasLink = alias.mosaicId ?? '';
            } else if (alias.type === 2) {
                aliasType = 'Address';
                aliasLink = alias.address ? hexToAddress(alias.address) : '';
            }

            const row = document.createElement('tr');
            row.style.cssText = idx % 2 === 0 ? 'background:#e8f8f0;' : 'background:#fff;';

            const cellData = [
                { text: nsFullName || nsId, bold: true },
                { text: nsId, mono: true },
                { text: expiryStr },
                { html: statusDot, center: true },
                { text: aliasType, center: true },
                { text: aliasLink, mono: true, small: true },
            ];
            cellData.forEach(({ text, html, bold, mono, center, small }) => {
                const td = document.createElement('td');
                td.style.cssText = `padding:5px 8px;border-bottom:1px solid #cde;text-align:${center ? 'center' : 'left'};${mono ? 'font-family:monospace;' : ''}${bold ? 'font-weight:bold;' : ''}${small ? 'font-size:11px;word-break:break-all;' : ''}`;
                if (html) td.innerHTML = html;
                else td.textContent = text ?? '';
                row.appendChild(td);
            });
            tblBody.appendChild(row);

            // セレクトボックスにも追加（ルートのみ）
            if (nsSel && (ns.depth ?? 1) === 1) {
                const opt = document.createElement('option');
                opt.value = nsFullName || nsId;
                opt.textContent = nsFullName || nsId;
                nsSel.appendChild(opt);
            }
        });

        tbl.appendChild(tblBody);
        nsTbl.innerHTML = '';
        nsTbl.appendChild(tbl);
    } catch (e) {
        console.error('[select_Page_namespace]', e);
        if (nsTbl) nsTbl.innerHTML = `<span style="color:red;">エラー: ${escapeHtml(e.message)}</span>`;
    }
}

// Metadata一覧ページ切り替え (v3版)
async function select_Page_meta() {
    const pageNum = Number(document.getElementById('page_num_meta')?.value ?? 1);
    const addr = window.SSS?.activeAddress;
    if (!addr) return;

    const metaTbl = document.getElementById('Meta_table');
    if (metaTbl) metaTbl.innerHTML = '<span style="color:#aaa;font-size:13px;">読み込み中...</span>';

    // Meta_select（キー選択セレクトボックス）をクリア
    const metaSel = document.querySelector('.Meta_select');
    if (metaSel) metaSel.innerHTML = '';

    try {
        const data = await fetchJson(new URL(
            `/metadata?targetAddress=${addr}&pageNumber=${pageNum}&pageSize=50`, NODE
        ));
        const metas = data.data ?? [];
        if (!metaTbl) return;

        // ── セレクトボックスにメタデータキーを追加 ──
        if (metaSel && metas.length > 0) {
            const sel = document.createElement('select');
            sel.className = 'select_Meta_key';
            sel.style.cssText = 'width:100%;padding:6px;border-radius:6px;font-family:monospace;';
            const defOpt = document.createElement('option');
            defOpt.value = '';
            defOpt.textContent = '--- 新規入力 ---';
            sel.appendChild(defOpt);
            metas.forEach(m => {
                const meta = m.metadataEntry ?? m;
                const key = meta.scopedMetadataKey ?? '';
                const opt = document.createElement('option');
                opt.value = key;
                opt.textContent = key;
                sel.appendChild(opt);
            });
            // 選択時に Meta_key へ自動入力（inputがあれば同期）
            sel.addEventListener('change', () => {
                const keyEl = document.getElementById('Meta_key');
                if (keyEl) keyEl.value = sel.value;
            });
            metaSel.appendChild(sel);
        }

        const tbl = document.createElement('table');
        tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;';
        const tblBody = document.createElement('tbody');

        // ヘッダー
        const headers = ['メタデータキー','タイプ','モザイクID / ネームスペース','Value(値)','送信者アドレス','対象アドレス'];
        const hdr = document.createElement('tr');
        headers.forEach(h => {
            const th = document.createElement('th');
            th.textContent = h;
            th.style.cssText = 'background:#0a5;color:#fff;padding:6px 8px;text-align:center;white-space:nowrap;';
            hdr.appendChild(th);
        });
        tblBody.appendChild(hdr);

        metas.forEach((m, idx) => {
            const meta = m.metadataEntry ?? m;
            // 値をhex→文字列デコード
            const valueHex = meta.value ?? '';
            let valueStr = '';
            try {
                valueStr = decodeURIComponent(escape(String.fromCharCode(
                    ...valueHex.match(/.{1,2}/g).map(b => parseInt(b, 16))
                )));
            } catch { valueStr = valueHex; }

            // タイプ判定 (0=Account, 1=Mosaic, 2=Namespace)
            const metaType = meta.metadataType ?? 0;
            const typeStr = metaType === 1 ? 'Mosaic' : metaType === 2 ? 'Namespace' : 'Account';
            const refId = meta.targetId ?? meta.scopedMetadataKey ?? '';

            const senderAddr = meta.sourceAddress?.length === 48
                ? hexToAddress(meta.sourceAddress) : (meta.sourceAddress ?? '');
            const targetAddr = meta.targetAddress?.length === 48
                ? hexToAddress(meta.targetAddress) : (meta.targetAddress ?? '');
            const metaKey = meta.scopedMetadataKey ?? '';

            const row = document.createElement('tr');
            row.style.cssText = idx % 2 === 0 ? 'background:#e8f8f0;' : 'background:#fff;';

            const cells = [
                { text: metaKey, mono: true },
                { text: typeStr, center: true },
                { text: typeStr !== 'Account' ? refId : '', mono: true, small: true },
                { text: valueStr, small: true },
                { text: senderAddr, mono: true, small: true },
                { text: targetAddr, mono: true, small: true },
            ];
            cells.forEach(({ text, mono, center, small }) => {
                const td = document.createElement('td');
                td.style.cssText = `padding:5px 8px;border-bottom:1px solid #cde;text-align:${center ? 'center' : 'left'};${mono ? 'font-family:monospace;' : ''}${small ? 'font-size:10px;word-break:break-all;' : ''}`;
                td.textContent = text ?? '';
                row.appendChild(td);
            });
            tblBody.appendChild(row);
        });

        tbl.appendChild(tblBody);
        metaTbl.innerHTML = '';
        metaTbl.appendChild(tbl);
    } catch (e) {
        console.error('[select_Page_meta]', e);
        if (metaTbl) metaTbl.innerHTML = `<span style="color:red;">エラー: ${escapeHtml(e.message)}</span>`;
    }
}

// =============================================================================
// モザイク保有者一覧 (v3版)
// =============================================================================

async function holder_list() {
    const pageNum = Number(document.getElementById('page_num_holder1')?.value ?? 1);
    const mosaicId = document.querySelector('.select_r')?.value ?? '';
    if (!mosaicId) {
        Swal.fire({ title: 'モザイクを選択してください', icon: 'warning' }); return;
    }

    const holderTbl = document.getElementById('holder_table');
    if (holderTbl) holderTbl.innerHTML = '<span style="color:#aaa;font-size:13px;">読み込み中...</span>';

    try {
        const moInfo = await getMosaicInfo(mosaicId);
        const div    = moInfo.divisibility ?? 0;
        const totalSupply = Number(BigInt(moInfo.supply ?? 0)) / Math.pow(10, div);

        const data = await fetchJson(new URL(
            `/accounts?mosaicId=${mosaicId}&orderBy=balance&order=desc&pageSize=100&pageNumber=${pageNum}`, NODE
        ));
        const accounts = data.data ?? [];

        // モザイク名・NS名表示
        const domMosaicRev = document.getElementById('mosaic_ID_rev');
        const domNsRev     = document.getElementById('namespace_rev');
        if (domMosaicRev) domMosaicRev.innerHTML = `<span style="font-family:monospace;font-size:13px;color:#555;">&lt; ${escapeHtml(mosaicId)} &gt;</span>`;
        if (domNsRev) {
            try {
                const nameRes  = await getMosaicsNames([mosaicId]);
                const nameEntry = nameRes?.[0];
                const n = nameEntry?.names?.[0];
                const nameStr = n && typeof n === 'object' ? n.name : (n ?? '');
                domNsRev.innerHTML = nameStr
                    ? `<big style="font-weight:bold;color:#0a5;">${escapeHtml(nameStr)}</big>`
                    : '';
            } catch { if (domNsRev) domNsRev.innerHTML = ''; }
        }

        if (!holderTbl) return;

        // ── テーブル構築 ──────────────────────────────────────────────────
        const tbl = document.createElement('table');
        tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;';

        const tblHead = document.createElement('thead');
        const hdrRow  = document.createElement('tr');
        ['順位','アドレス','保有量','シェア(%)'].forEach(h => {
            const th = document.createElement('th');
            th.textContent = h;
            th.style.cssText = 'background:#0a5;color:#fff;padding:6px 8px;text-align:center;white-space:nowrap;position:sticky;top:0;';
            hdrRow.appendChild(th);
        });
        tblHead.appendChild(hdrRow);
        tbl.appendChild(tblHead);

        const tblBody = document.createElement('tbody');
        const rows = []; // CSV用

        // ── NFT画像取得・表示（mosaic-center.net）─────────────────────
        const domMosaicImg = document.getElementById('mosaic_img');
        if (domMosaicImg) domMosaicImg.innerHTML = ''; // 画像をクリア
        fetch(`https://mosaic-center.net/db/api.php?mode=search&mosaicid=${mosaicId}`)
            .then(r => r.ok ? r.json() : null)
            .then(imgData => {
                if (domMosaicImg && imgData && imgData[0] && imgData[0][7]) {
                    domMosaicImg.innerHTML = `
                        <br><div style="text-align:center;">
                            <a class="btn-style-link" href="https://mosaic-center.net/" target="_blank">Mosaic Center</a>
                            <br><br>
                            <a href="${EXPLORER}/mosaics/${escapeHtml(mosaicId)}" target="_blank" style="display:inline-block;width:200px;">
                                <img class="mosaic_img" src="${escapeHtml(safeImageUrl(imgData[0][7]))}" width="200" style="border-radius:8px;box-shadow:0 2px 8px #0003;">
                            </a>
                        </div>`;
                }
            })
            .catch(() => {});

        accounts.forEach((entry, idx) => {
            const account = entry.account ?? entry;
            const address = account.address?.length === 48
                ? hexToAddress(account.address) : (account.address ?? '');
            const rawAmt   = account.mosaics?.find(m => m.id.toUpperCase() === mosaicId.toUpperCase())?.amount ?? 0;
            const amount   = Number(BigInt(rawAmt)) / Math.pow(10, div);
            const amountDisp = amount.toLocaleString(undefined, { minimumFractionDigits: div, maximumFractionDigits: div });
            const share    = totalSupply > 0 ? (amount / totalSupply * 100) : 0;
            const shareDisp = share.toFixed(4);
            const rank     = idx + 1 + 100 * (pageNum - 1);

            const row = document.createElement('tr');
            row.style.cssText = idx % 2 === 0 ? 'background:#e8f8f0;' : 'background:#fff;';
            if (rank <= 3) row.style.fontWeight = 'bold';

            const tdRank = document.createElement('td');
            tdRank.textContent = String(rank);
            tdRank.style.cssText = 'text-align:center;padding:5px 6px;border-bottom:1px solid #cde;white-space:nowrap;';

            const tdAddr = document.createElement('td');
            const link   = document.createElement('a');
            link.href    = `${EXPLORER}/accounts/${address}`;
            link.target  = '_blank';
            link.textContent = address;
            link.style.cssText = 'font-family:monospace;font-size:10px;word-break:break-all;color:#059;';
            tdAddr.style.cssText = 'padding:5px 6px;border-bottom:1px solid #cde;';
            tdAddr.appendChild(link);

            const tdAmt = document.createElement('td');
            tdAmt.textContent = amountDisp;
            tdAmt.style.cssText = 'text-align:right;padding:5px 8px;border-bottom:1px solid #cde;font-family:monospace;';

            const tdShare = document.createElement('td');
            tdShare.textContent = `${shareDisp}%`;
            tdShare.style.cssText = 'text-align:right;padding:5px 8px;border-bottom:1px solid #cde;color:#0a5;';

            row.append(tdRank, tdAddr, tdAmt, tdShare);
            tblBody.appendChild(row);
            rows.push([rank, address, amountDisp, `${shareDisp}%`]);
        });

        tbl.appendChild(tblBody);
        holderTbl.innerHTML = '';
        holderTbl.appendChild(tbl);

        // ── CSVダウンロードボタン ───────────────────────────────────────
        const csvBtn = document.getElementById('download_csv_button');
        if (csvBtn) {
            csvBtn.onclick = () => {
                const header = '順位,アドレス,保有量,シェア(%)';
                const csv    = [header, ...rows.map(r => r.join(','))].join('\n');
                const blob   = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                const url    = URL.createObjectURL(blob);
                const a      = document.createElement('a');
                a.href = url; a.download = `rich_list_${mosaicId}_p${pageNum}.csv`;
                a.click(); URL.revokeObjectURL(url);
            };
            csvBtn.style.display = rows.length > 0 ? 'inline-block' : 'none';
        }
    } catch (e) {
        console.error('[holder_list]', e);
        if (holderTbl) holderTbl.innerHTML = `<span style="color:red;">エラー: ${escapeHtml(e.message)}</span>`;
    }
}

// =============================================================================
// 有効期限計算 / NS手数料計算 (v3版)
// =============================================================================

async function ex_date1() {
    const blocks = Number(document.getElementById('Duration1')?.value ?? 0);
    const el = document.getElementById('ex_date1');
    if (!el) return;
    try {
        if (blocks === 0) { el.innerHTML = `<p style="font-size:20px;color:blue">無期限 ∞</p>`; return; }
        const chain = await getChainInfo();
        const currentBlock = await getBlockByHeight(Number(chain.height));
        const ts = Number(currentBlock.timestamp) + blocks * 30000;
        const date = new Date((epochAdjustment + ts / 1000) * 1000);
        el.innerHTML = `<p style="font-size:20px;color:blue">有効期限　${date.toLocaleString('ja-JP')}</p>`;
    } catch (e) {
        console.warn('[ex_date1]', e);
    }
}

// 可分性に応じて供給量の入力可能範囲ヒントの小数点位置を更新
// 供給量の絶対上限は「8,999,999,999 × 10^6」で固定（Symbolの仕様）。
// SupplyAmount欄はこれを可分性(10^divisibility)で割った「見た目の単位」で入力するため、
// 可分性が変わると小数点の位置だけがずれる。
// プレースホルダーは入力中に消えて見えなくなるため、常時表示のヒント要素に出す。
function updateSupplyPlaceholder() {
    const divisibility = Number(document.getElementById('Divisibility')?.value ?? 0);
    const hintEl = document.getElementById('supply-amount-range');
    if (!hintEl) return;
    const raw = '8999999999000000';
    const intLen = raw.length - divisibility;
    const max = divisibility === 0 ? raw : `${raw.slice(0, intLen)}.${raw.slice(intLen)}`;
    hintEl.textContent = `1 〜 ${max}`;
}

// モザイク供給量の絶対上限（raw最小単位）: 8,999,999,999 × 10^6（Symbolの仕様、可分性に関わらず固定）
const MAX_SUPPLY_RAW = 8999999999000000n;

// 供給量入力を可分性に応じて自動フォーマット
// 末尾N桁（Nは可分性）を小数部として扱うレジ入力方式（数字を打つと自動で小数点が入る）
// 併せて上限超過を判定し、エラー表示を切り替える
function formatSupplyAmountInput() {
    const divisibility = Number(document.getElementById('Divisibility')?.value ?? 0);
    const input = document.getElementById('SupplyAmount');
    const errorEl = document.getElementById('supply-amount-error');
    if (!input) return;
    // 全角数字（IMEが全角モードの場合）を半角に正規化してから数字以外を除去
    const halfWidth = input.value.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    const digits = halfWidth.replace(/\D/g, '');
    if (!digits) {
        input.value = '';
        if (errorEl) errorEl.style.display = 'none';
        input.classList.remove('msig-send-input-error');
        return;
    }

    const overMax = BigInt(digits) > MAX_SUPPLY_RAW;

    if (divisibility === 0) {
        input.value = digits.replace(/^0+(?=\d)/, '');
    } else {
        const padded = digits.padStart(divisibility + 1, '0');
        const intPart = padded.slice(0, padded.length - divisibility).replace(/^0+(?=\d)/, '') || '0';
        const decPart = padded.slice(padded.length - divisibility);
        input.value = `${intPart}.${decPart}`;
    }

    if (errorEl) errorEl.style.display = overMax ? 'block' : 'none';
    input.classList.toggle('msig-send-input-error', overMax);
}

// アカウント初期化を待たずに使える純粋なUIヘルパーなので、定義直後に即座にwindowへ公開する
// （initAccountAndUI等の中だけで公開すると、ウォレット接続が終わるまでinput属性から呼べない）
window.updateSupplyPlaceholder = updateSupplyPlaceholder;
window.formatSupplyAmountInput = formatSupplyAmountInput;

let ex_date2_seq = 0;

async function ex_date2() {
    const mySeq = ++ex_date2_seq;
    const blocks = Number(document.getElementById('Duration2')?.value ?? 0);
    const nsName = (document.getElementById('Namespace')?.value ?? '').trim().toLowerCase();
    const el = document.getElementById('ex_date2');
    if (!el) return;
    try {
        const chain = await getChainInfo();
        if (mySeq !== ex_date2_seq) return; // 後発の呼び出しに追い越された場合は結果を捨てる
        const currentHeight = Number(chain.height);
        const currentBlock = await getBlockByHeight(currentHeight);
        const currentTs = Number(currentBlock.timestamp);
        // 1日 ≒ 2880ブロック（30秒/ブロック）
        const daysStr = (blocks / 2880).toLocaleString('ja-JP', { maximumFractionDigits: 1 });

        function heightToDateStr(height) {
            const diffBlocks = height - currentHeight;
            const ts = currentTs + diffBlocks * 30000;
            return new Date((epochAdjustment + ts / 1000) * 1000).toLocaleString('ja-JP', {
                year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
            });
        }

        // 入力中のネームスペース名が既存アカウントに存在するか確認（更新かどうかの判定）
        let existingEndHeight = null;
        if (nsName) {
            try {
                const nsPath = sdkSymbol.generateNamespacePath(nsName);
                const nsHexId = nsPath[nsPath.length - 1].toString(16).toUpperCase();
                const nsInfo = await fetchJson(new URL(`/namespaces/${nsHexId}`, NODE));
                existingEndHeight = Number(nsInfo.namespace.endHeight);
            } catch {
                existingEndHeight = null; // 見つからない = 新規登録扱い
            }
        }

        if (mySeq !== ex_date2_seq) return; // 後発の呼び出しに追い越された場合は結果を捨てる

        if (existingEndHeight) {
            // REST APIのendHeightには猶予期間(GRACE_BLOCK)が最初から加算されているため、
            // 表示用の「有効期限」はここからGRACE_BLOCK分を差し引いた時点になる
            const currentTrueExpiry = existingEndHeight - GRACE_BLOCK;
            // 残りの総有効期間（更新後の残存ブロック数）が現在から5,256,000ブロック（約5年）を超えていないか
            // ※existingEndHeightは猶予期間込みの生値なので、上限側にも同じ猶予期間分を加算して比較する
            const remainingToExpiry = existingEndHeight - currentHeight;
            const maxAddableBlocks = (5256000 + GRACE_BLOCK) - remainingToExpiry;
            const overLimit = blocks > maxAddableBlocks;
            const maxAddableDaysStr = (maxAddableBlocks / 2880).toLocaleString('ja-JP', { maximumFractionDigits: 1 });
            el.innerHTML = `
                <div>レンタル期間　約${daysStr}日</div>
                <div>現在の有効期限　${heightToDateStr(currentTrueExpiry)}</div>
                <div style="font-size:16px;color:${overLimit ? 'red' : 'blue'};font-weight:bold;">更新後の有効期限　${heightToDateStr(currentTrueExpiry + blocks)}</div>
                ${overLimit ? `<div style="color:red;">⚠️ 延長できるのはあと最大 ${maxAddableBlocks.toLocaleString()} ブロック（約${maxAddableDaysStr}日、〜${heightToDateStr(currentHeight + 5256000)}まで）です</div>` : ''}
            `;
        } else {
            el.innerHTML = `
                <div>レンタル期間　約${daysStr}日</div>
                <div style="font-size:16px;color:blue;font-weight:bold;">有効期限（新規登録）　${heightToDateStr(currentHeight + blocks)}</div>
            `;
        }
    } catch (e) {
        console.warn('[ex_date2]', e);
    }
}

// レンタル期間（Duration2）の範囲チェック（86400〜5256000ブロック）をリアルタイムに表示
function validateDuration2() {
    const input = document.getElementById('Duration2');
    const errorEl = document.getElementById('duration2-error');
    if (!input) return;
    const raw = input.value.trim();
    const val = Number(raw);
    const outOfRange = raw !== '' && (val < 86400 || val > 5256000);
    if (errorEl) errorEl.style.display = outOfRange ? 'block' : 'none';
    input.classList.toggle('msig-send-input-error', outOfRange);
}
window.validateDuration2 = validateDuration2;

// 入力のたびにex_date2/feeCalcを叩くとAPI呼び出しが多すぎるため、入力が一旦止まってから実行する（デバウンス）
let ns_duration_debounceTimer = null;
function debounced_ex_date2_feeCalc() {
    clearTimeout(ns_duration_debounceTimer);
    ns_duration_debounceTimer = setTimeout(() => {
        ex_date2();
        feeCalc();
    }, 400);
}
window.debounced_ex_date2_feeCalc = debounced_ex_date2_feeCalc;

async function feeCalc() {
    const blocks = Number(document.getElementById('Duration2')?.value ?? 0);
    const feeEl = document.getElementById('ns_fee');
    if (!feeEl) return;
    try {
        const feeRes = await fetchJson(new URL('/network/fees/rental', NODE));
        const perBlock = Number(feeRes.effectiveRootNamespaceRentalFeePerBlock ?? 0);
        const total = (blocks * perBlock / 1_000_000).toFixed(6);
        feeEl.innerHTML = `<p style="font-size:20px;color:blue">レンタル手数料　 ${Number(total).toLocaleString()} XYM</p>`;
    } catch (e) {
        console.warn('[feeCalc]', e);
    }
}

// =============================================================================
// Metadata種別UI切り替え
// =============================================================================

async function MetaKey_select() {
    const metaType = document.getElementById('Meta_type')?.value ?? '';
    const domAddress = document.getElementById('meta_address');
    const domMosaic = document.getElementById('meta_mosaic');
    const domNamespace = document.getElementById('meta_namespace');
    const addr = window.SSS?.activeAddress;

    if (metaType === '0') {
        if (domMosaic) domMosaic.style.display = 'none';
        if (domNamespace) domNamespace.style.display = 'none';
        if (domAddress) domAddress.innerHTML = `
            <div class="Form-Item_Meta">
            <p class="Form-Item-Label"><span class="Form-Item-Label-Required_Meta">Address</span></p>
            <input type="text" class="Form-Item-Input_Meta" id="Meta_address_input"
                   placeholder="${addr ?? ''}" />
            </div>`;

    } else if (metaType === '1') {
        // ── Mosaic: 自身が作成したモザイクをセレクトに表示 ──
        if (domAddress) domAddress.innerHTML = '';
        if (domMosaic) domMosaic.style.display = 'flex';
        if (domNamespace) domNamespace.style.display = 'none';

        const mosaicContainer = domMosaic?.querySelector('.select_mosaicID');
        if (mosaicContainer && addr) {
            mosaicContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';
            try {
                const res = await fetchJson(new URL(
                    `/mosaics?ownerAddress=${addr}&pageSize=100`, NODE
                ));
                const mosaics = res.data ?? [];

                if (mosaics.length === 0) {
                    mosaicContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">作成済みモザイクなし</span>';
                } else {
                    const ids = mosaics.map(m => m.mosaic?.id ?? m.id);
                    let nameMap = {};
                    try {
                        const namesRes = await getMosaicsNames(ids);
                        for (const entry of (namesRes ?? [])) {
                            const n = entry.names?.[0];
                            nameMap[(entry.mosaicId ?? '').toUpperCase()] =
                                (n && typeof n === 'object') ? n.name : (n ?? null);
                        }
                    } catch { /* 名前取得失敗は無視 */ }

                    const sel = document.createElement('select');
                    sel.className = 'select_Meta_mosaic';
                    sel.style.cssText = 'width:100%;padding:6px;border-radius:6px;font-size:13px;';
                    for (const entry of mosaics) {
                        const mosaicId = (entry.mosaic?.id ?? entry.id ?? '').toUpperCase();
                        const name = nameMap[mosaicId] ?? null;
                        const opt = document.createElement('option');
                        opt.value = mosaicId;
                        opt.textContent = name ? `${name} (${mosaicId})` : mosaicId;
                        sel.appendChild(opt);
                    }
                    mosaicContainer.innerHTML = '';
                    mosaicContainer.appendChild(sel);
                }
            } catch (e) {
                console.error('[MetaKey_select] mosaic fetch error', e);
                mosaicContainer.innerHTML = `<span style="color:red;font-size:12px;">エラー: ${escapeHtml(e.message)}</span>`;
            }
        }

    } else if (metaType === '2') {
        // ── Namespace: 自身が所有するNSをセレクトに表示 ──
        if (domAddress) domAddress.innerHTML = '';
        if (domMosaic) domMosaic.style.display = 'none';
        if (domNamespace) domNamespace.style.display = 'flex';

        const nsContainer = domNamespace?.querySelector('.Namespace_select_N');
        if (nsContainer && addr) {
            nsContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">読み込み中...</span>';
            try {
                const res = await fetchJson(new URL(
                    `/namespaces?ownerAddress=${addr}&pageSize=100`, NODE
                ));
                const namespaces = res.data ?? [];

                if (namespaces.length === 0) {
                    nsContainer.innerHTML = '<span style="color:#aaa;font-size:12px;">所有ネームスペースなし</span>';
                } else {
                    const sel = document.createElement('select');
                    sel.className = 'select_Meta_ns';
                    sel.style.cssText = 'width:100%;padding:6px;border-radius:6px;font-size:13px;';
                    for (const entry of namespaces) {
                        const ns = entry.namespace ?? entry;
                        const nsId = ns.id ?? '';
                        // フルネームを組み立て (level0[.level1[.level2]])
                        const levels = [ns.name, ns.level1, ns.level2].filter(Boolean);
                        const fullName = levels.length > 0 ? levels.join('.') : nsId;
                        const opt = document.createElement('option');
                        opt.value = nsId;
                        opt.textContent = fullName !== nsId ? fullName : nsId;
                        sel.appendChild(opt);
                    }
                    nsContainer.innerHTML = '';
                    nsContainer.appendChild(sel);
                }
            } catch (e) {
                console.error('[MetaKey_select] namespace fetch error', e);
                nsContainer.innerHTML = `<span style="color:red;font-size:12px;">エラー: ${escapeHtml(e.message)}</span>`;
            }
        }

    } else {
        if (domAddress) domAddress.innerHTML = '';
        if (domMosaic) domMosaic.style.display = 'none';
        if (domNamespace) domNamespace.style.display = 'none';
    }
}

// =============================================================================
// マルチシグ ツリー (Canvas 2D 描画版)
// =============================================================================

// ツリー探索用キャッシュ
const _msigVisited = new Set();
const _msigNodeMap = new Map();

async function _msigFetchInfo(address) {
    try {
        const data = await getMultisigAccountInfo(address);
        return data?.multisig ?? null;
    } catch (e) {
        return null;
    }
}

async function _msigBuildTreeNode(address) {
    if (_msigVisited.has(address)) return _msigNodeMap.get(address);
    _msigVisited.add(address);
    const info = await _msigFetchInfo(address);
    const dispShort = address.slice(0, 6) + '...' + address.slice(-6);
    const isActive = (address === (window.SSS?.activeAddress ?? ''));
    const node = {
        addr: address,
        label: dispShort,
        approval: info?.minApproval ?? 0,
        removal: info?.minRemoval ?? 0,
        children: [],
        isActive,
        isMsig: (info?.cosignatoryAddresses?.length ?? 0) > 0,
    };
    _msigNodeMap.set(address, node);
    return node;
}

async function _msigFindRoots(address) {
    const info = await _msigFetchInfo(address);
    if (!info || (info.multisigAddresses ?? []).length === 0) return [address];
    const roots = [];
    for (const raw of info.multisigAddresses) {
        const addr = raw.length === 48 ? hexToAddress(raw) : raw;
        roots.push(...(await _msigFindRoots(addr)));
    }
    return roots;
}

async function _msigProcessCosignatories(address) {
    const node = await _msigBuildTreeNode(address);
    if (!node) return null;
    const info = await _msigFetchInfo(address);
    if (!info) return node;
    for (const raw of (info.cosignatoryAddresses ?? [])) {
        const childAddr = raw.length === 48 ? hexToAddress(raw) : raw;
        const child = await _msigProcessCosignatories(childAddr);
        if (child && !node.children.some(c => c.addr === child.addr)) {
            node.children.push(child);
        }
    }
    return node;
}

// getMsigGraph を使ってグラフ構造をフラットに取得
async function _msigBuildGraphData() {
    const addr = window.SSS?.activeAddress;
    if (!addr) {
        console.warn('[msigTree] SSS.activeAddress not set');
        return null;
    }
    console.log('[msigTree] fetching graph for:', addr);

    // まず自分自身の情報
    const selfInfo = await getMultisigAccountInfo(addr).catch(() => null);
    const selfMsig = selfInfo?.multisig;
    console.log('[msigTree] selfMsig:', selfMsig);

    // グラフを取得
    const graph = await getMsigGraph(addr).catch(e => { console.warn(e); return []; });
    console.log('[msigTree] graph:', graph);

    return { addr, selfMsig, graph };
}


// Canvas にツリーを描画
function _msigRenderCanvas(canvas, trees) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    if (!trees || trees.length === 0) {
        ctx.fillStyle = '#aaa';
        ctx.font = '14px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('マルチシグ情報なし', W / 2, H / 2);
        return;
    }

    const NODE_W = 150, NODE_H = 50, H_GAP = 60, V_GAP = 80;

    // BFS でレイアウト計算
    function calcLayout(root, startX, startY) {
        const levels = [];
        const queue = [{ node: root, depth: 0 }];
        while (queue.length > 0) {
            const { node, depth } = queue.shift();
            if (!levels[depth]) levels[depth] = [];
            levels[depth].push(node);
            node._depth = depth;
            for (const child of (node.children ?? [])) {
                queue.push({ node: child, depth: depth + 1 });
            }
        }
        // 各ノードの x,y を設定
        for (let d = 0; d < levels.length; d++) {
            const levelNodes = levels[d];
            const totalW = levelNodes.length * NODE_W + (levelNodes.length - 1) * H_GAP;
            let x = startX + (W - totalW) / 2;
            for (const n of levelNodes) {
                n._x = x + NODE_W / 2;
                n._y = startY + d * (NODE_H + V_GAP) + NODE_H / 2;
                x += NODE_W + H_GAP;
            }
        }
        return levels.length;
    }

    let offsetY = 20;
    for (const root of trees) {
        const depth = calcLayout(root, 0, offsetY);
        offsetY += depth * (NODE_H + V_GAP) + 40;
    }

    // 接続線を描画
    function drawLines(node) {
        for (const child of (node.children ?? [])) {
            ctx.beginPath();
            ctx.strokeStyle = '#c4b5fd';
            ctx.lineWidth = 1.5;
            ctx.moveTo(node._x, node._y + NODE_H / 2);
            const midY = (node._y + child._y) / 2;
            ctx.lineTo(node._x, midY);
            ctx.lineTo(child._x, midY);
            ctx.lineTo(child._x, child._y - NODE_H / 2);
            ctx.stroke();
            drawLines(child);
        }
    }

    // ノードを描画
    function drawNode(node) {
        const x = node._x - NODE_W / 2;
        const y = node._y - NODE_H / 2;
        const r = 10;

        // 枠
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + NODE_W - r, y);
        ctx.quadraticCurveTo(x + NODE_W, y, x + NODE_W, y + r);
        ctx.lineTo(x + NODE_W, y + NODE_H - r);
        ctx.quadraticCurveTo(x + NODE_W, y + NODE_H, x + NODE_W - r, y + NODE_H);
        ctx.lineTo(x + r, y + NODE_H);
        ctx.quadraticCurveTo(x, y + NODE_H, x, y + NODE_H - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();

        if (node.isActive) {
            ctx.fillStyle = '#fef9c3';
        } else if (node.isMsig) {
            ctx.fillStyle = '#fce7f3';
        } else {
            ctx.fillStyle = '#ede9fe';
        }
        ctx.fill();
        ctx.strokeStyle = node.isMsig ? '#f9a8d4' : '#c4b5fd';
        ctx.lineWidth = 2;
        ctx.stroke();

        // ラベル
        ctx.fillStyle = '#374151';
        ctx.font = 'bold 11px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(node.label, node._x, node._y - 4);

        // 承認/削除
        if (node.approval > 0) {
            ctx.fillStyle = '#6d28d9';
            ctx.font = '10px sans-serif';
            ctx.fillText(`署名 ${node.approval} / 削除 ${node.removal}`, node._x, node._y + 12);
        }

        for (const child of (node.children ?? [])) {
            drawNode(child);
        }
    }

    for (const root of trees) {
        drawLines(root);
        drawNode(root);
    }
}

export async function loadMsigTree() {
    const container = document.getElementById('msig-tree-container');
    if (!container) { console.warn('[loadMsigTree] #msig-tree-container not found'); return; }

    container.innerHTML = '<div style="color:#888;padding:20px;text-align:center;">読み込み中...</div>';

    const activeAddr = window.SSS?.activeAddress;
    if (!activeAddr) {
        container.innerHTML = '<div style="color:#e53e3e;padding:20px;">SSSアカウント未接続</div>';
        return;
    }

    try {
        const [selfData, graph] = await Promise.all([
            getMultisigAccountInfo(activeAddr).catch(() => null),
            getMsigGraph(activeAddr).catch(() => []),
        ]);
        const selfMsig = selfData?.multisig;

        // ── ノードマップ構築 ─────────────────────────────────────────
        const toAddr = raw => (!raw ? '' : raw.length === 48 ? hexToAddress(raw) : raw.length === 39 ? raw : '');
        const nodeMap = new Map();
        const addNode = (addr, msig) => {
            if (!addr || nodeMap.has(addr)) return;
            nodeMap.set(addr, {
                minApproval: msig.minApproval ?? 0,
                minRemoval:  msig.minRemoval  ?? 0,
                cosigs:  (msig.cosignatoryAddresses ?? []).map(toAddr).filter(Boolean),
                parents: (msig.multisigAddresses    ?? []).map(toAddr).filter(Boolean),
            });
        };
        for (const lv of (graph ?? [])) {
            for (const e of (lv.multisigEntries ?? [])) {
                const msig = e.multisig ?? e;
                addNode(toAddr(msig.accountAddress ?? ''), msig);
            }
        }
        if (!nodeMap.has(activeAddr) && selfMsig) addNode(activeAddr, selfMsig);
        if (!nodeMap.has(activeAddr)) nodeMap.set(activeAddr, { minApproval:0, minRemoval:0, cosigs:[], parents:[] });

        // ── nodeMap に未登録のコサイナーを追加でフェッチ ────────────────
        // getMsigGraph は carol5 の直系パスのみ返すので、
        // 兄弟マルチシグ（例: carol2）の子が取得されない。
        // cosignatoryAddresses に出てくる未登録アドレスを追加フェッチする。
        {
            const allCosigAddrs = new Set();
            for (const info of nodeMap.values()) {
                for (const c of info.cosigs) allCosigAddrs.add(c);
            }
            const unknownAddrs = [...allCosigAddrs].filter(a => !nodeMap.has(a));
            if (unknownAddrs.length > 0) {
                const fetchResults = await Promise.all(
                    unknownAddrs.map(a => getMultisigAccountInfo(a).catch(() => null))
                );
                unknownAddrs.forEach((a, i) => {
                    const msig = fetchResults[i]?.multisig;
                    if (msig) {
                        addNode(a, msig);
                    } else {
                        // 通常アカウント（連署者のみ）
                        nodeMap.set(a, { minApproval:0, minRemoval:0, cosigs:[], parents:[] });
                    }
                });
            }
        }

                // ── ルート探索 ───────────────────────────────────────────────
        let roots = [...nodeMap.keys()].filter(a => {
            const pars = nodeMap.get(a).parents;
            return pars.length === 0 || !pars.some(p => nodeMap.has(p));
        });
        if (roots.length === 0) roots = [activeAddr];

        // ── ツリー構築 ───────────────────────────────────────────────
        // ancestors: 現在の再帰スタック（循環のみ防ぐ。同じノードが別ブランチに出ることは許可する）
        function buildNode(addr, ancestors = new Set()) {
            if (ancestors.has(addr)) return null; // 真の循環のみ防ぐ
            const info = nodeMap.get(addr) ?? { cosigs:[], parents:[], minApproval:0, minRemoval:0 };
            const newAnc = new Set(ancestors);
            newAnc.add(addr);
            return {
                addr,
                isMsig:    info.cosigs.length > 0,
                minAp:     info.minApproval,
                minRm:     info.minRemoval,
                isActive:  addr === activeAddr,
                children:  info.cosigs.map(c => buildNode(c, newAnc)).filter(Boolean),
            };
        }
        const trees = roots.map(r => buildNode(r)).filter(Boolean);

        // ── レイアウト ───────────────────────────────────────────────
        const NW=190, NH=72, HGAP=24, VGAP=60;
        function countLeaves(n) { return n.children.length === 0 ? 1 : n.children.reduce((s,c)=>s+countLeaves(c),0); }
        function layout(n, xStart, depth) {
            const leaves = countLeaves(n);
            const w = leaves*NW + (leaves-1)*HGAP;
            n._x = xStart + (w - NW) / 2;
            n._y = depth * (NH + VGAP);
            let cx = xStart;
            for (const c of n.children) {
                const cl = countLeaves(c);
                layout(c, cx, depth+1);
                cx += cl*NW + (cl-1)*HGAP + HGAP;
            }
        }
        let totalX = 0, maxDepth = 0;
        function getDepth(n, d) { maxDepth = Math.max(maxDepth, d); n.children.forEach(c=>getDepth(c,d+1)); }
        trees.forEach(t => {
            layout(t, totalX, 0);
            totalX += countLeaves(t)*NW + (countLeaves(t)-1)*HGAP + HGAP*4;
            getDepth(t, 0);
        });

        const svgW = Math.max(totalX, 500);
        const svgH = (maxDepth+1)*(NH+VGAP) + 60;

        // ── SVG 描画 ─────────────────────────────────────────────────
        const addrShort = a => a ? (a.slice(0,7)+'...'+a.slice(-7)) : '?';

        function renderNode(n) {
            const x=n._x, y=n._y+20;
            let fillAttr, strokeAttr, strokeW;
            if (n.isActive) {
                // アクティブアカウント：金色グラジェント + グロー
                fillAttr = 'url(#gradActive)';
                strokeAttr = '#f59e0b';
                strokeW = 3;
            } else if (n.isMsig) {
                fillAttr = 'url(#gradMsig)';
                strokeAttr = '#c084fc';
                strokeW = 2;
            } else {
                fillAttr = 'url(#gradCosig)';
                strokeAttr = '#67e8f9';
                strokeW = 1.5;
            }

            const labelY = n.isMsig ? y+20 : y + NH/2 + 4;
            let inner = `<text x="${x+NW/2}" y="${labelY}" text-anchor="middle" font-size="11" font-weight="bold" fill="#fff">${escapeHtml(addrShort(n.addr))}</text>`;
            if (n.isMsig) {
                inner += `<text x="${x+NW/2}" y="${y+36}" text-anchor="middle" font-size="10" fill="#fff">最小承認者数: ${escapeHtml(n.minAp)}</text>`;
                inner += `<text x="${x+NW/2}" y="${y+50}" text-anchor="middle" font-size="10" fill="#fff">最小削除承認者数: ${escapeHtml(n.minRm)}</text>`;
            }

            // グロー効果（アクティブのみ）
            const glowEl = n.isActive
                ? `<rect x="${x-4}" y="${y-4}" width="${NW+8}" height="${NH+8}" rx="14" ry="14" fill="none" stroke="#fcd34d" stroke-width="2" opacity="0.5"/>`
                : '';

            let childSvg = '';
            for (const c of n.children) {
                const px = x+NW/2, py = y+NH;
                const cx2 = c._x+NW/2, cy2 = c._y+20;
                const midY = (py+cy2)/2;
                childSvg += `<path d="M${px},${py} L${px},${midY} L${cx2},${midY} L${cx2},${cy2}" fill="none" stroke="#94a3b8" stroke-width="1.5"/>`;
                childSvg += renderNode(c);
            }

            return `${childSvg}
${glowEl}
<rect x="${x}" y="${y}" width="${NW}" height="${NH}" rx="10" ry="10" fill="${fillAttr}" stroke="${strokeAttr}" stroke-width="${strokeW}"/>
${inner}`;
        }

        const allSvg = trees.map(t=>renderNode(t)).join('');

        const svgHtml = `<svg id="msig-tree-svg" xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" style="display:block;cursor:grab;">
  <defs>
    <linearGradient id="gradActive" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f59e0b"/>
      <stop offset="100%" stop-color="#fbbf24"/>
    </linearGradient>
    <linearGradient id="gradMsig" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#818cf8"/>
      <stop offset="100%" stop-color="#c084fc"/>
    </linearGradient>
    <linearGradient id="gradCosig" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#22d3ee"/>
      <stop offset="100%" stop-color="#818cf8"/>
    </linearGradient>
  </defs>
  ${allSvg}
</svg>`;

        // ── Pan 可能なラッパー ────────────────────────────────────────
        container.innerHTML = `
<div style="padding:4px 8px;font-size:11px;color:#9ca3af;flex-shrink:0;">
  🟡 現在のアカウント　🟣 マルチシグ　🔵 連署者　｜ ドラッグで移動できます
</div>
<div id="msig-pan-area" style="flex:1;overflow:hidden;cursor:grab;min-height:380px;position:relative;">
  <div id="msig-pan-inner" style="position:absolute;top:0;left:0;will-change:transform;">
    ${svgHtml}
  </div>
</div>`;


        // ── ドラッグ pan ＋ ホイールズームイベント ─────────────────────
        const panArea  = document.getElementById('msig-pan-area');
        const panInner = document.getElementById('msig-pan-inner');
        let isDragging = false, startX = 0, startY = 0, translateX = 0, translateY = 0, scale = 1;
        const applyTransform = () => {
            panInner.style.transform = `translate(${translateX}px,${translateY}px) scale(${scale})`;
            panInner.style.transformOrigin = '0 0';
        };
        panArea.addEventListener('mousedown', e => {
            isDragging = true;
            startX = e.clientX - translateX;
            startY = e.clientY - translateY;
            panArea.style.cursor = 'grabbing';
            e.preventDefault();
        });
        window.addEventListener('mousemove', e => {
            if (!isDragging) return;
            translateX = e.clientX - startX;
            translateY = e.clientY - startY;
            applyTransform();
        });
        window.addEventListener('mouseup', () => {
            isDragging = false;
            if (panArea) panArea.style.cursor = 'grab';
        });

        // ホイールでズーム
        panArea.addEventListener('wheel', e => {
            e.preventDefault();
            const rect = panArea.getBoundingClientRect();
            const mouseX = e.clientX - rect.left;
            const mouseY = e.clientY - rect.top;
            const delta = e.deltaY < 0 ? 1.1 : 0.9;
            const newScale = Math.min(3, Math.max(0.2, scale * delta));
            // ズームの中心をマウス位置に合わせる
            translateX = mouseX - (mouseX - translateX) * (newScale / scale);
            translateY = mouseY - (mouseY - translateY) * (newScale / scale);
            scale = newScale;
            applyTransform();
        }, { passive: false });

        // タッチ対応
        panArea.addEventListener('touchstart', e => {
            const t = e.touches[0];
            isDragging = true;
            startX = t.clientX - translateX;
            startY = t.clientY - translateY;
        }, { passive: true });
        panArea.addEventListener('touchmove', e => {
            if (!isDragging) return;
            const t = e.touches[0];
            translateX = t.clientX - startX;
            translateY = t.clientY - startY;
            applyTransform();
        }, { passive: true });
        panArea.addEventListener('touchend', () => { isDragging = false; });

    } catch (e) {
        console.error('[loadMsigTree] error:', e);
        container.innerHTML = `<div style="color:#e53e3e;padding:20px;">取得失敗: ${escapeHtml(e?.message ?? String(e))}</div>`;
    }
}



