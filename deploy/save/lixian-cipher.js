/**
 * 115 离线下载（lixianssp）请求体加密。
 *
 * 移植自巡影 A 方案 pan115-lixian-cipher.ts（那份已经与 Python 参考实现逐向量核对过）。
 * 只需要「请求方向」：响应成功与否是明文顶层字段，不需要实现解密。
 */
'use strict';

var RSA_N = BigInt(
  '0x8686980c0f5a24c4b9d43020cd2c22703ff3f450756529058b1cf88f09b8602136477198a6e2683149659bd122c33592fdb5ad47944ad1ea4d36c6b172aad6338c3bb6ac6227502d010993ac967d1aef00f0c8e038de2e4d3bc2ec368af2e9f10a6f1eda4f7262f136420c07c331b871bf139f74f3010e3c4fe57df3afb71683'
);
var RSA_E = 0x10001n;
var RSA_KEY = Uint8Array.from([0x8d, 0xa5, 0xa5, 0x8d]);
var G_KEY_L = Uint8Array.from([0x78, 0x06, 0xad, 0x4c, 0x33, 0x86, 0x5d, 0x18, 0x4c, 0x01, 0x3f, 0x46]);

function xor115(src, key) {
  var out = new Uint8Array(src.length);
  var head = src.length % 4; /* 115 的怪癖：用 mod 4，不是 mod key.length */
  for (var k = 0; k < head; k++) out[k] = src[k] ^ key[k];
  for (var a = head; a < src.length; a += key.length) {
    var size = Math.min(key.length, src.length - a);
    for (var j = 0; j < size; j++) out[a + j] = src[a + j] ^ key[j];
  }
  return out;
}

function bytesToBigInt(bytes) {
  var result = 0n;
  for (var i = 0; i < bytes.length; i++) result = (result << 8n) | BigInt(bytes[i]);
  return result;
}

function bigIntToBytes(value, length) {
  var bytes = new Uint8Array(length);
  var remaining = value;
  for (var i = length - 1; i >= 0; i--) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

function modPow(base, exponent, modulus) {
  var result = 1n;
  var b = base % modulus;
  var e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    e >>= 1n;
    b = (b * b) % modulus;
  }
  return result;
}

function padPkcs1(message) {
  var block = new Uint8Array(128);
  var fill = 126 - message.length;
  for (var k = 0; k < fill; k++) block[1 + k] = 0x02;
  block.set(message, 2 + fill);
  return bytesToBigInt(block);
}

function rsaEncryptWithPubkey(data) {
  var out = [];
  for (var l = 0; l < data.length; l += 117) {
    var chunk = data.subarray(l, l + 117);
    var cipher = modPow(padPkcs1(chunk), RSA_E, RSA_N);
    var bytes = bigIntToBytes(cipher, 128);
    for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  }
  return Uint8Array.from(out);
}

/** 返回 base64 字符串，可直接作为 data=<值> 提交。 */
function lixianRsaEncrypt(data) {
  var reversed = xor115(data, RSA_KEY).reverse();
  var xorData = new Uint8Array(16 + reversed.length);
  xorData.set(xor115(reversed, G_KEY_L), 16);
  return Buffer.from(rsaEncryptWithPubkey(xorData)).toString('base64');
}

module.exports = { lixianRsaEncrypt: lixianRsaEncrypt };
