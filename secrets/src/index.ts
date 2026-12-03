// Secret rules. A credential that matches is replaced with SECRET_MARK, so it is never stored
// and never recalled. There are two sets:
//
// - `redact` is the memory engine's set, unchanged. The engine runs it on every event before
//   sealing it. Its rules were chosen and measured in Metaphor's lab, so they grow there, not
//   here.
// - `redactDeveloper` adds the shapes a developer's machine holds: provider keys, PEM private
//   keys, JWTs, URLs with a password, connection strings and assignments to secret names. The
//   capture plugin runs it before a turn leaves the machine.
//
// Neither catches every credential. A lower-case hex key or a password written in prose passes,
// and so does a URL password holding an unencoded /, as in redis://u:ab/cd@host: taking / as
// part of a password would mask the port and path of every http://host:8080/a@b. The server
// runs `redact` on everything it stores, which is the backstop for what passes here.
//
// Every rule runs in time linear in the text's length, because these run on whatever a person
// pastes. A rule either starts only where no character of its class comes before, so a run of
// those characters has one start, or scans a class that the next start's text ends. No
// quantifier repeats another over the same characters. The tests time each rule on input
// built to defeat it.

/** What a credential is replaced with. */
export const SECRET_MARK = "[secret]";

// --- The engine's rules ------------------------------------------------------------------

// Token shapes we know: Stripe, OpenAI-style, GitHub, AWS access key IDs and Slack.
const KNOWN =
  /\b(?:sk_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

// Any other token of 24 or more characters that holds a digit, a lower-case letter and an
// upper-case letter: a high-entropy string no known shape covers.
const GENERIC =
  /\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]+\b/g;

// A GENERIC match lies inside one run of its characters and needs all three kinds in it.
// Running GENERIC only on such runs gives the same result in linear time. On the whole text
// it is quadratic: every hyphen in "a-a-a-…" starts a lookahead that scans to the run's end.
const RUN = /[A-Za-z0-9_-]{24,}/g;
const mixed = (run: string) => /\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run);

/**
 * Replaces every credential the engine's rules match in `text` with SECRET_MARK. Known shapes
 * go first. This is what the engine runs on every event; its behaviour must not change here.
 */
export function redact(text: string): string {
  return text
    .replace(KNOWN, SECRET_MARK)
    .replace(RUN, (run) => (mixed(run) ? run.replace(GENERIC, SECRET_MARK) : run));
}

// --- The developer shapes ------------------------------------------------------------------

// A PEM private key block, from its BEGIN line to its END line: PKCS#1 and #8, encrypted,
// EC, OpenSSH and PGP. The body stops at the next BEGIN or END line, so a block cut off before
// its END is still masked to the end of the text, and an unclosed BEGIN can't make the next
// block's scan rescan it. It also matches inside a JSON string, such as a Google Cloud
// service-account file's "private_key", where each line break is the two characters \n.
const PEM =
  /-----BEGIN[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----[^-]*(?:-(?!----(?:BEGIN|END))[^-]*)*(?:-----END[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----)?/g;

// A JSON Web Token: base64url header and payload, both JSON objects, so both start "eyJ", and
// a signature, empty when unsigned. A JWT carries a bearer's access.
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

// The password in a URL's user info: postgres://app:PASSWORD@db, redis://:PASSWORD@cache. Only
// the password is masked, so the rest of the URL stays readable. A password may hold an
// unencoded @ or #, so it runs to the last @ before the host: the greedy class backs off to
// it. It stops at / and ?, so an @ in the path or query is not taken for the host's. Every
// start holds a /, so no scan runs past the next start.
const URL_PASSWORD = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/?]+@/g;

// An Authorization header's credentials: "Bearer abc…" or "Basic dXNl…".
const AUTH_SCHEME = /(?<![A-Za-z0-9_])(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{16,})/gi;

// An assignment: NAME=value in a .env file, a shell or a connection string, name: value in
// YAML, "name": "value" in JSON, --name=value on a command line and name=value in code. Every
// assignment matches, so that one assignment's value isn't scanned again as the start of
// another; `assignment` decides which to mask. The name is matched whole and tested apart: a
// pattern that found "TOKEN" inside a name would repeat over the name's characters.
const ASSIGNMENT =
  /(?<![A-Za-z0-9_.-])(-{0,2})(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\2([ \t]*)([=:])([ \t]*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'`;]+))/g;

// A name that holds a secret, in upper snake case, by its last words: DB_PASSWORD,
// STRIPE_SECRET_KEY, GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY. Matching the end keeps names that
// only describe a secret, such as TOKEN_LIMIT, PASSWORD_MIN_LENGTH or private_key_id.
const SECRET_NAME =
  /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|CREDENTIALS?|AUTHORIZATION|DSN|(?:API|ACCESS|PRIVATE|AUTH|SIGNING|ENCRYPTION|MASTER|SECRET|CLIENT|ACCOUNT|SERVICE|APP|LICENSE)_?KEY)(?:_(?:BASE|VALUE))?$/;

// A value that only points at a secret, judged on the whole value: $VAR, ${VAR}, ${VAR:-x},
// $(command), ${{ expr }}, {{ var }}, <your-key>, %(pw)s and %VAR%. A $VAR is upper case, as
// environment variables are, so a password that starts with $, such as $ecret1, is masked.
// An unquoted value stops at a space, so "${{ secrets.X }}" reaches here as its opener "${{";
// a template opener alone counts as a reference too.
const REFERENCE =
  /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_]\w*(?::?[-=?+][^{}\n]*)?\}|\$\([^()\n]*\)|\$?\{\{(?:[^{}\n]*\}\})?|<[^<>\n]*>|%\(\w+\)s|%\w+%)$/;

// A value that is no secret: a mask (****, xxxx), a flag, a small number such as a length or
// a port, a type in a declaration (password: string), or a YAML block scalar's indicator
// (password: >-), whose value is on the lines below; BLOCK_SCALAR masks those.
const NOT_SECRET =
  /^(?:(.)\1*|true|false|null|nil|none|undefined|yes|no|on|off|\d{1,9}|string|number|boolean|str|int|bytes|bool|float|any|unknown|object|[|>][-+0-9]{0,2})$/i;

// An identifier: a variable or constant in code, such as password or DEFAULT_TOKEN.
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_.]*$/;

// A dotted path such as process.env.API_KEY or settings.password: code, not a literal.
const PATH = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/;

// What a bare value in code must look like to be masked: a token, not an expression.
const TOKEN_LIKE = /^[A-Za-z0-9+/=_.~-]{8,}$/;

// A bare value that calls something, such as getToken() in token=getToken(): code, not a secret.
const CALL = /^[A-Za-z_$][\w$.]*\(/;

// A parameter in a URL's query or fragment: ?access_token=…, &sig=…, #id_token=…. ASSIGNMENT
// can't see these, because it reads "https:" as a name and the rest of the URL as its value.
// The value stops at the next parameter and at brackets, so "[secret]" is never matched again.
const QUERY = /([?&#])([A-Za-z][A-Za-z0-9_.-]*)=([^&#\s"'`<>()[\]{}]+)/g;

// Query parameter names that hold a secret besides SECRET_NAME's (api_key, access_key,
// client_secret and the rest): a bare key, a signature (sig, X-Amz-Signature) and an OAuth
// authorization code. A code is short-lived but, until it is used, anyone holding it and the
// client's credentials can trade it for tokens, and it is what an OAuth redirect URL pasted
// from a browser carries. key, sig and code match only as the whole name, so status_code,
// country_code, sort_key and ExclusiveStartKey are left. A bare code= that is a promo code is
// still masked, which costs one value, not the turn.
const QUERY_NAME = /^(?:KEY|SIG|CODE)$|(?:^|_)SIGNATURE$/;

// A shell default for a secret-named variable: ${DB_PASSWORD:-literal}, ${TOKEN:=literal} or
// ${TOKEN:+literal}. The literal is used as the secret, so it is masked. ${X:?message} holds an
// error message, not a value, and is left. The default stops at a brace, so each scan ends at
// the next ${.
const DEFAULT = /\$\{([A-Za-z_]\w*)(:?[-=+])([^{}\n]+)\}/g;

// A YAML block scalar for a key: "password: >-" or "key: |" with the value on the indented lines
// below. Each body line is indented past the key; the body ends at the first line that isn't.
// A line that starts no block fails within itself, and a body is read once, so the scan is
// linear.
const BLOCK_SCALAR =
  /^([ \t]*)(?:-[ \t]+)?(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\2[ \t]*:[ \t]*[|>][-+0-9]{0,2}[ \t]*\n((?:\1[ \t]+[^\n]*(?:\n|$))+)/gm;

// Provider keys with a fixed prefix, besides those the engine knows: AWS temporary and other
// access key IDs, GitHub OAuth, user, server and refresh tokens, Stripe restricted keys and
// webhook secrets, Slack refresh, config and app tokens and webhook URLs, Google API keys,
// OAuth client secrets and access tokens, Cloudflare Origin CA keys, API tokens, Wrangler
// OAuth tokens and Access service secrets, npm, GitLab, Hugging Face and PyPI tokens, and
// Metaphor's own tokens. OpenAI (sk-, sk-proj-) and Anthropic (sk-ant-) keys are already the
// engine's sk- shape.
const PROVIDER =
  /(?<![A-Za-z0-9_-])(?:A(?:SIA|BIA|CCA)[0-9A-Z]{16}(?![A-Za-z0-9])|gh[ousr]_[A-Za-z0-9]{36,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{24,}|xoxe\.xox[bp]-[A-Za-z0-9-]{10,}|xox[ce]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/]{20,}|AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])|GOCSPX-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{20,}|v1\.0-[a-f0-9]{24}-[a-f0-9]{146}|cf(?:ut|at|oat|ast|k)_[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{50,}|mtph_[A-Za-z0-9_-]{16,})/g;

/** A name in upper snake case: apiKey, api-key and api.key all become API_KEY. */
const snake = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[.-]/g, "_")
    .toUpperCase();

const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/**
 * `value` without the commas and closing brackets after it, which are code around it. A
 * bracket the value opened itself, as in {abc123}, belongs to the value and stays.
 */
function trimClosers(value: string): [string, string] {
  const open: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  const shut: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  for (const char of value) {
    if (char in open) open[char] = (open[char] ?? 0) + 1;
    const opener = OPENER[char];
    if (opener !== undefined) shut[opener] = (shut[opener] ?? 0) + 1;
  }
  let end = value.length;
  while (end > 0) {
    const char = value.charAt(end - 1);
    const opener = OPENER[char];
    if (opener === undefined && char !== ",") break;
    if (opener !== undefined) {
      if ((shut[opener] ?? 0) <= (open[opener] ?? 0)) break;
      shut[opener] = (shut[opener] ?? 0) - 1;
    }
    end--;
  }
  return [value.slice(0, end), value.slice(end)];
}

/** Whether `char` is a space or a tab. */
const blank = (char: string) => char === " " || char === "\t";

/**
 * Whether the assignment at `offset` is configuration rather than code: it starts a line (in
 * .env, YAML or compose, also after `export ` or a YAML list's `- `), follows a `;`, `?` or `&`
 * (a connection string or a URL query), or is a --flag. Each call reads back only over the
 * blanks and the one word before the assignment, which no other assignment reads, so the scan
 * stays linear.
 */
function configuration(text: string, offset: number, dashes: string): boolean {
  if (dashes !== "") return true;
  const previous = text.charAt(offset - 1);
  if (previous === ";" || previous === "?" || previous === "&") return true;
  let i = offset - 1;
  while (i >= 0 && blank(text.charAt(i))) i--;
  if (i < offset - 1 && text.charAt(i) === "-") {
    i--;
  } else if (i < offset - 1 && i >= 5 && text.slice(i - 5, i + 1) === "export") {
    i -= 6;
  } else {
    return i < 0 || text.charAt(i) === "\n";
  }
  while (i >= 0 && blank(text.charAt(i))) i--;
  return i < 0 || text.charAt(i) === "\n";
}

/**
 * Whether more follows `end` on its line, after a blank, so the value is the first word of a
 * phrase. A closing bracket, comma or comment after it ends the value instead, as in
 * { password: hunter2pass }.
 */
function phrase(text: string, end: number): boolean {
  let i = end;
  while (i < text.length && blank(text.charAt(i))) i++;
  const next = text.charAt(i);
  return i > end && next !== "" && !"\r\n#,;)]}".includes(next);
}

/** Whether a value is left as written: empty, already masked, a reference or no secret. */
const keep = (value: string) =>
  value === "" || value === SECRET_MARK || REFERENCE.test(value) || NOT_SECRET.test(value);

/** An identifier with no mix of letters and digits, which a generated secret would have. */
const plainIdentifier = (value: string) =>
  IDENTIFIER.test(value) && !(/\d/.test(value) && /[A-Za-z]/.test(value));

/**
 * One ASSIGNMENT match, with its value masked if the name names a secret.
 *
 * The same `password=password` is a literal in a .env file and a variable in a Python call.
 * The two are told apart by where the assignment sits. In configuration (`configuration`), and
 * for NAME=value with an upper-case name, which is how environment variables are set, every
 * bare literal is masked: POSTGRES_PASSWORD: example hides "example". In code, a bare value
 * that is a plain identifier or an expression is left, and only a token is masked, so
 * f(password=password, token=DEFAULT_TOKEN) stays as written. A quoted value is a literal
 * anywhere and is masked, with one exception: words with spaces between them, in code or under
 * a camelCase key, are prose such as "forgotPassword": "Forgot your password?", which i18n
 * files and UI code hold far more often than passphrases. In configuration and under an
 * environment name, DB_PASSWORD="correct horse battery staple" is masked. The cost is a
 * password that looks like a plain identifier, assigned bare in code, such as
 * login(password=hunter), and a passphrase under a camelCase key in code, which pass.
 */
function assignment(
  match: string,
  dashes: string,
  quote: string,
  name: string,
  before: string,
  sep: string,
  after: string,
  double: string | undefined,
  single: string | undefined,
  bare: string | undefined,
  offset: number,
  text: string,
): string {
  if (!SECRET_NAME.test(snake(name))) return match;
  const head = `${dashes}${quote}${name}${quote}${before}${sep}${after}`;
  const environment =
    sep === "=" &&
    before === "" &&
    after === "" &&
    /[A-Z]/.test(name) &&
    name === name.toUpperCase();
  const config = environment || configuration(text, offset, dashes);
  const quoted = double ?? single;
  if (quoted !== undefined) {
    const prose = /\s/.test(quoted) && (!config || /[a-z][A-Z]/.test(name));
    if (keep(quoted) || prose) return match;
    const mark = double !== undefined ? '"' : "'";
    return `${head}${mark}${SECRET_MARK}${mark}`;
  }
  // A mark ends in "]", which trimClosers would cut, so a masked value is checked whole.
  if (bare === undefined || bare.startsWith(SECRET_MARK)) return match;
  const [value, closers] = trimClosers(bare);
  if (keep(value) || CALL.test(value) || PATH.test(value)) return match;
  // After a colon, an unquoted value followed by more words is prose: "password: see the
  // vault". After =, words that follow are a command, as in DB_PASSWORD=x npm start.
  if (sep === ":" && phrase(text, offset + match.length)) return match;
  if (config) {
    // A closer after an identifier (password: example,) marks an object in code.
    if (closers !== "" && plainIdentifier(value)) return match;
  } else if (!TOKEN_LIKE.test(value) || plainIdentifier(value)) {
    return match;
  }
  return `${head}${SECRET_MARK}${closers}`;
}

/** One QUERY match, with its value masked if the parameter's name names a secret. */
function query(match: string, lead: string, name: string, value: string): string {
  const upper = snake(name);
  if (!SECRET_NAME.test(upper) && !QUERY_NAME.test(upper)) return match;
  return REFERENCE.test(value) ? match : `${lead}${name}=${SECRET_MARK}`;
}

/** One DEFAULT match, with its literal masked if the variable names a secret. */
function fallback(match: string, name: string, op: string, value: string): string {
  if (!SECRET_NAME.test(snake(name)) || value === SECRET_MARK || REFERENCE.test(value)) {
    return match;
  }
  return `$\{${name}${op}${SECRET_MARK}}`;
}

/** One BLOCK_SCALAR match, with its body replaced by one mark if the key names a secret. */
function blockScalar(
  match: string,
  _indent: string,
  _quote: string,
  name: string,
  body: string,
): string {
  if (!SECRET_NAME.test(snake(name))) return match;
  const indent = /^[ \t]*/.exec(body)?.[0] ?? "";
  const end = body.endsWith("\n") ? "\n" : "";
  return `${match.slice(0, match.length - body.length)}${indent}${SECRET_MARK}${end}`;
}

/** The developer shapes alone, without the engine's rules. */
function developerShapes(text: string): string {
  return text
    .replace(PEM, SECRET_MARK)
    .replace(JWT, SECRET_MARK)
    .replace(URL_PASSWORD, `$1${SECRET_MARK}@`)
    .replace(QUERY, query)
    .replace(DEFAULT, fallback)
    .replace(BLOCK_SCALAR, blockScalar)
    .replace(AUTH_SCHEME, (match, scheme: string, gap: string, credentials: string) =>
      /\d/.test(credentials) && /[A-Za-z]/.test(credentials)
        ? `${scheme}${gap}${SECRET_MARK}`
        : match,
    )
    .replace(ASSIGNMENT, assignment)
    .replace(PROVIDER, SECRET_MARK);
}

/**
 * Replaces every credential in `text` with SECRET_MARK, by the engine's rules and the
 * developer shapes. Run it on text that leaves a developer's machine. Running it twice gives
 * the same text as running it once.
 */
export function redactDeveloper(text: string): string {
  return redact(developerShapes(text));
}

// --- How much is secret --------------------------------------------------------------------

/**
 * Above this share of definite secrets a text is mostly secret: what is left is a frame
 * around credentials, such as a pasted .env file or key, with too little of the person's own
 * words to be worth keeping. The capture plugin drops such a turn rather than send it.
 * Dropping every turn with any match would lose too much ordinary code talk to false
 * positives, so a turn at or below this is sent masked.
 */
export const MOSTLY_SECRET = 0.5;

/**
 * A turn shorter than this is never mostly secret. In a short turn one key or one long name is
 * most of the text, so the share says little, and masking already hides the key.
 */
export const MOSTLY_SECRET_MIN_LENGTH = 200;

/**
 * The share of `text`'s characters that are definite secrets, from 0 to 1: what the developer
 * shapes and the engine's known prefixes match. The engine's generic rule is left out. It
 * matches any long run mixing digits and both cases, so a name such as
 * handleOAuth2CallbackForGitHubProvider would count.
 */
export function maskedShare(text: string): number {
  if (text.length === 0) return 0;
  const masked = developerShapes(text).replace(KNOWN, SECRET_MARK);
  const marks = (value: string) => value.split(SECRET_MARK).length - 1;
  // A mark the text held already is the person's text, not masking.
  const added = marks(masked) - marks(text);
  const kept = masked.length - added * SECRET_MARK.length;
  return Math.min(1, Math.max(0, (text.length - kept) / text.length));
}

/** Whether the capture plugin should drop `text` rather than send it masked. */
export function mostlySecret(text: string): boolean {
  return text.length >= MOSTLY_SECRET_MIN_LENGTH && maskedShare(text) > MOSTLY_SECRET;
}
