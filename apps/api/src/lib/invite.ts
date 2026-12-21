// 注册邀请码：8 位大写字母 + 数字，去掉易混淆的 0/O、1/I/L，
// 展示时格式化为 XXXX-XXXX，库里存规范化形式（大写、无连字符）。
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

export function generateInviteCode(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join('')
}

// 会员兑换码：与邀请码同一字母表，但 12 位（XXXX-XXXX-XXXX），
// 兑换码直接换会员天数，比邀请码更值钱，长一点防猜。
export function generateRedemptionCode(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join('')
}

// 展示格式化：8 位 XXXX-XXXX，12 位 XXXX-XXXX-XXXX。
export function formatCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, '$1-')
}

// 用户输入容错：大小写、连字符、空格都不计较，只留字母数字再比对。
export function normalizeInviteCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '')
}
