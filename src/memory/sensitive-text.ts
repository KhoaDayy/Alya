// Recognize common identifiers and sensitive disclosures before writing raw messages.
export function looksSensitive(text: string): boolean {
  const normalized = text.normalize('NFKC').toLocaleLowerCase('vi-VN').replace(/\p{Cf}/gu, '');
  if (/(?:\p{Nd}[\s().+-]*){7,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\/|<@!?\d+>/iu.test(normalized)) return true;
  return /mật khẩu|địa chỉ|số điện thoại|căn cước|tài khoản ngân hàng|sức khỏe|chẩn đoán|bệnh án|lương|thu nhập|xu hướng tính dục|chính trị|mã otp|api[_ -]?key|secret|password|phone number|street address|diagnosed|bank account|sexual orientation|political affiliation/iu.test(normalized);
}
