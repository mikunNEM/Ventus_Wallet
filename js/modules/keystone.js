/**
 * keystone.js - KeyStone（モバイルウォレット。利用者向けの表示名は Kusabit）連携。対応するのは一人の署名で済む取引
 *
 * 2人以上の承認が必要な取引（アグリゲートボンデッドとハッシュロック）は、署名後のハッシュの求め方が
 * 未対応なので止めている。連署とメッセージの暗号化・復号は、KeyStone に機能がない。
 *
 * KeyStone のアプリ内ブラウザには window.SSS がなく window.catapult がある。
 * 既存コードは window.SSS を参照するので、署名に必要な分を window.SSS として用意する。
 */

import { facade, sdkCore, sdkSymbol } from './config.js';

const UNSUPPORTED_TYPES = [0x4241, 0x4148]; // アグリゲートボンデッド、ハッシュロック
const SIGN_TIMEOUT_MS = 180_000; // 確認画面の返事を待つ上限
const WATCH_INTERVAL_MS = 500;   // アカウントの変化を確かめる間隔（変化の通知はないので見比べる）

let account = null;     // 接続中のアカウント。接続が解除されている間は null
let cancelSign = null;  // 返事を待っている署名の依頼をやめる関数

const ERROR_TEXT = {
    UserRejected: 'Kusabitで取り消されました。',
    Unauthorized: 'Kusabitとの接続と、署名の許可を確かめてください。',
    Busy: 'Kusabitがほかの依頼を処理中です。少し待ってからお試しください。',
    InvalidRequest: 'Kusabitが依頼の内容を受け付けませんでした。',
    InternalError: 'Kusabitが処理できませんでした。',
};

// Kusabitのエラーを、name に種類（UserRejected など）が入ったエラーにそろえる。知らない形はそのまま返す
function toWalletError(e) {
    const text = `${e?.code ?? ''} ${e?.message ?? e}`;
    const code = Object.keys(ERROR_TEXT).find(c => text.includes(c));
    if (!code) return e;
    const error = new Error(ERROR_TEXT[code] + (e?.reason ? `（${e.reason}）` : ''), { cause: e });
    error.name = code;
    return error;
}

// 署名を依頼して返事を待つ。返事が来ないことがあるので、時間切れとアカウントの変化で待つのをやめる
// （確認画面はKusabitに残り、後から承認されることもあるが、その結果は使わないので送信されない）
function requestSign(api, unsignedHex) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(
            `${SIGN_TIMEOUT_MS / 60_000}分待ちましたが、Kusabitから返事がありませんでした。この取引は送信していません。`
        )), SIGN_TIMEOUT_MS);
        cancelSign = () => reject(new Error('署名の途中でKusabitのアカウントが変わりました。この取引は送信していません。'));
        // 値やエラーをその場で返す実装もあるので、then の中で呼ぶ
        Promise.resolve()
            .then(() => api.requestSignTransaction(unsignedHex))
            .then(resolve, e => reject(toWalletError(e)))
            .finally(() => clearTimeout(timer));
    });
}

// 署名部分（先頭8バイトの後の64バイト）を除いた内容
const withoutSignature = (hex) => hex.slice(0, 16) + hex.slice(16 + 128);

function unsupported(name) {
    return () => { throw new Error(`Kusabitでは${name}に対応していません。`); };
}

async function signTransaction(api, unsignedHex) {
    const unsigned = sdkSymbol.models.TransactionFactory.deserialize(sdkCore.utils.hexToUint8(unsignedHex));
    if (UNSUPPORTED_TYPES.includes(unsigned.type.value)) unsupported('、2人以上の承認が必要な取引')();

    const network = await api.getCurrentNetwork();
    if (network.type !== facade.network.identifier) {
        throw new Error('Kusabitのネットワークが切り替わっています。ページを再読み込みしてください。');
    }

    const result = await requestSign(api, unsignedHex);
    const signedHex = typeof result === 'string' ? result : result?.payload;
    if (!signedHex) throw new Error('Kusabitから署名済みデータが返りませんでした。');

    // 依頼した内容と同じで、署名が正しいことを確認してから送信に回す
    const signed = sdkSymbol.models.TransactionFactory.deserialize(sdkCore.utils.hexToUint8(signedHex));
    const sameBody = withoutSignature(signedHex.toUpperCase()) === withoutSignature(unsignedHex.toUpperCase());
    if (!sameBody || !facade.verifyTransaction(signed, signed.signature)) {
        throw new Error('Kusabitの署名結果が依頼内容と一致しません。');
    }
    console.log('[keystone] signed by', signed.signerPublicKey.toString());
    return signedHex;
}

/**
 * KeyStone 内で開いた場合はアカウントを取得して window.SSS を用意する。
 * それ以外（SSS拡張など）では何もしない。loadSDK() の後、ノード選択の前に呼ぶ。
 */
export async function setupKeyStone() {
    const api = window.catapult;
    if (window.SSS || !api?.requestSignTransaction) return;

    try {
        await api.requestPermissions(); // 引数なしで呼ぶ。先に呼ばないと Unauthorized になる
        account = await api.getActiveAccount();
        let pendingHex = null;

        window.SSS = {
            activeAddress: account.address,
            activePublicKey: account.publicKey,
            activeName: account.name,
            setTransactionByPayload: (hex) => { pendingHex = hex; },
            requestSign: () => signTransaction(api, pendingHex),
            requestSignCosignatureTransaction: unsupported('連署'),
            setMessage: unsupported('メッセージの暗号化'),
            setEncryptedMessage: unsupported('メッセージの復号'),
        };
    } catch (e) {
        console.error('[keystone]', e);
        await Swal.fire({ title: 'Kusabitに接続できません', text: toWalletError(e)?.message ?? String(e), icon: 'error' });
    }
}

/**
 * Kusabitでのアカウントの切り替え・接続の解除を見張る。Kusabitにつないでいなければ何もしない。
 * window.SSS を新しいアカウントに書き換えてから onChange を呼ぶ。
 * @param {(account: object|null) => void} onChange - 接続が解除されたときは null
 */
export function watchKeyStoneAccount(onChange) {
    if (!account) return;
    const api = window.catapult;
    const key = (a) => a && [a.address, a.publicKey, a.name].join();

    setInterval(async () => {
        let current;
        try {
            current = await api.getActiveAccount() ?? null;
        } catch (e) {
            if (toWalletError(e)?.name !== 'Unauthorized') return; // 一時的な失敗は、解除とみなさない
            current = null;
        }
        if (key(current) === key(account)) return;

        account = current;
        cancelSign?.();
        if (current) Object.assign(window.SSS, {
            activeAddress: current.address,
            activePublicKey: current.publicKey,
            activeName: current.name,
        });
        onChange(current);
    }, WATCH_INTERVAL_MS);
}
