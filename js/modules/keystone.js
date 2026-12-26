/**
 * keystone.js - KeyStone（モバイルウォレット。利用者向けの表示名は Kusabit）連携。対応するのは送金のみ
 *
 * KeyStone のアプリ内ブラウザには window.SSS がなく window.catapult がある。
 * 既存コードは window.SSS を参照するので、送金に必要な分を window.SSS として用意する。
 */

import { facade, sdkCore, sdkSymbol } from './config.js';

const TRANSFER_TYPE = 0x4154;

// 署名部分（先頭8バイトの後の64バイト）を除いた内容
const withoutSignature = (hex) => hex.slice(0, 16) + hex.slice(16 + 128);

function unsupported(name) {
    return () => { throw new Error(`Kusabitでは${name}に対応していません。送金のみ利用できます。`); };
}

async function signTransfer(api, account, unsignedHex) {
    const unsigned = sdkSymbol.models.TransactionFactory.deserialize(sdkCore.utils.hexToUint8(unsignedHex));
    if (unsigned.type.value !== TRANSFER_TYPE) unsupported('この操作')();

    const network = await api.getCurrentNetwork();
    if (network.type !== facade.network.identifier) {
        throw new Error('Kusabitのネットワークが切り替わっています。ページを再読み込みしてください。');
    }

    const result = await api.requestSignTransaction(unsignedHex);
    const signedHex = typeof result === 'string' ? result : result?.payload;
    if (!signedHex) throw new Error('Kusabitから署名済みデータが返りませんでした。');

    // 依頼した内容と同じで、署名が正しいことを確認してから送信に回す
    const signed = sdkSymbol.models.TransactionFactory.deserialize(sdkCore.utils.hexToUint8(signedHex));
    const sameBody = withoutSignature(signedHex.toUpperCase()) === withoutSignature(unsignedHex.toUpperCase());
    if (!sameBody || !facade.verifyTransaction(signed, signed.signature)) {
        throw new Error('Kusabitの署名結果が依頼内容と一致しません。アカウントを切り替えた場合は再読み込みしてください。');
    }
    console.log('[keystone] signed by', account.address);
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
        const account = await api.getActiveAccount();
        let pendingHex = null;

        window.SSS = {
            activeAddress: account.address,
            activePublicKey: account.publicKey,
            activeName: account.name,
            setTransactionByPayload: (hex) => { pendingHex = hex; },
            requestSign: () => signTransfer(api, account, pendingHex),
            requestSignCosignatureTransaction: unsupported('連署'),
            setMessage: unsupported('メッセージの暗号化'),
            setEncryptedMessage: unsupported('メッセージの復号'),
        };
    } catch (e) {
        console.error('[keystone]', e);
        await Swal.fire({ title: 'Kusabitに接続できません', text: e?.message ?? String(e), icon: 'error' });
    }
}
