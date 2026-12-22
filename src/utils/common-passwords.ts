/* Plan 82: very common passwords of 8 characters or more, refused at sign-up and reset. A short list by
design: it stops the first guesses of an attacker, and is no replacement for the sign-in limits.
Compared without case or surrounding spaces. */
const COMMON = new Set(
  `12345678 123456789 1234567890 0123456789 9876543210 87654321 987654321 11111111 00000000 88888888 99999999
  12341234 11223344 12344321 123123123 123321123 112233445566 123456780 12345679 1234567891 12345678910
  password password1 password12 password123 password1234 password12345 password! password@123 password@1 passw0rd
  p@ssw0rd p@ssword p@ssw0rd123 pass1234 pass12345 pass@123 pass@1234 mypassword newpassword changeme changeme123
  qwertyui qwertyuiop qwerty12 qwerty123 qwerty1234 qwerty12345 qwerty123456 1q2w3e4r 1q2w3e4r5t 1qaz2wsx q1w2e3r4
  asdfghjk asdfghjkl zxcvbnm123 abcd1234 abc12345 abc123456 abcdefgh abcdefghi a1b2c3d4 aa123456 a12345678 1234abcd
  iloveyou iloveyou1 iloveyou2 sunshine princess football baseball superman batman123 starwars whatever trustno1
  computer internet samsung1 michelle jennifer liverpool chocolate butterfly spiderman pokemon123 dragon123 monkey123
  welcome1 welcome12 welcome123 welcome@123 letmein1 letmein123 admin123 admin1234 admin12345 admin@123 administrator
  india123 india@123 indian123 bharat123 krishna123 ganesh123 jaishreeram sairam123 mumbai123 delhi123
  test1234 testtest test12345 temp1234 default1 secret123 login123 guest123 user1234 root1234 master123
  hospital hospital1 hospital123 hospital@123 clinic123 clinic@123 doctor123 doctor@123 patient123 reception reception123
  agentdesk agentdesk1 agentdesk123 agentdesk@123`
    .split(/\s+/)
    .filter(Boolean),
);

export function isCommonPassword(password: string): boolean {
  return COMMON.has(password.normalize("NFKC").trim().toLowerCase());
}
