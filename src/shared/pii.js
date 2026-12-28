// 注意：检测用的正则不要带 g 标志（.test() 会受 lastIndex 影响导致结果交替），
// 替换用的正则单独构造并带 g。
const ID_CARD_SRC = String.raw`(?<!\d)\d{17}[\dXx](?!\d)`;
const PHONE_SRC = String.raw`(?<!\d)1[3-9]\d{9}(?!\d)`;
const EMAIL_SRC = String.raw`[\w.+-]+@[\w-]+\.[\w.-]+`;

const ID_CARD = new RegExp(ID_CARD_SRC);
const PHONE = new RegExp(PHONE_SRC);
const EMAIL = new RegExp(EMAIL_SRC);

const ID_CARD_G = new RegExp(ID_CARD_SRC, 'g');
const PHONE_G = new RegExp(PHONE_SRC, 'g');
const EMAIL_G = new RegExp(EMAIL_SRC, 'g');

export function redact(text) {
  return String(text)
    .replace(ID_CARD_G, '[身份证号]')
    .replace(PHONE_G, '[手机号]')
    .replace(EMAIL_G, '[邮箱]');
}

export function hasSensitive(text) {
  const s = String(text);
  return ID_CARD.test(s) || PHONE.test(s) || EMAIL.test(s);
}
