// Finding out what a field on someone else's page is for.

/** Password fields that a "show password" button may turn into text. */
const knownPasswords = new WeakSet();

const hint = (field) => (field.getAttribute("autocomplete") || "").toLowerCase();
// A field named "getAttribute" would hide the form's own method.
const attribute = Element.prototype.getAttribute;
export const words = (...elements) =>
  elements
    .filter((e) => e instanceof Element)
    .flatMap((e) => ["id", "class", "name", "action", "placeholder", "aria-label", "data-testid"].map((a) => attribute.call(e, a) ?? ""))
    .join(" ")
    .toLowerCase();

const isCode = (field) => hint(field).includes("one-time-code") || /(^|[\s_-])(otp|totp|2fa|mfa|one[\s_-]?time)/.test(words(field));
// Stores often mask the verification code with type=password. Never send a
// payment field through the login or generator paths, even as a username.
function payment(field) {
  if (/\bcc-/.test(hint(field))) return true;
  // One attribute at a time, and never the class: joined text finds "cvc" in a
  // generated class name and "ccnum" in "acc-num".
  const texts = ["id", "name", "placeholder", "aria-label", "data-testid"].map((a) => attribute.call(field, a) ?? "");
  for (const l of field.labels ?? []) texts.push(l.textContent);
  if (texts.some((t) => /cvv|cvc|cvn|cav2|cardverification|securitycode|cardnumber|cardpin|(?<!a)ccnum|cardcode/.test(t.toLowerCase().replace(/[^a-z0-9]/g, "")))) return true;
  if (field.type !== "password" && !knownPasswords.has(field)) return false;
  const form = field.form;
  return (field.maxLength > 0 && field.maxLength <= 4) ||
    !!(form && Element.prototype.querySelector.call(form, 'input[autocomplete*="cc-" i], input[name*="cardnumber" i], input[name*="card_number" i]'));
}
const isPassword = (field) => (field.type === "password" || knownPasswords.has(field)) && !isCode(field) && !payment(field);
const isName = (field) => ["text", "email", "tel"].includes(field.type) && !knownPasswords.has(field) && !isCode(field) && !payment(field);
export const shown = (field) => field.isConnected && field.checkVisibility({ visibilityProperty: true, opacityProperty: true });
const usable = (field) =>
  shown(field) && !field.disabled && !field.readOnly;

/** Before a click can change their type. */
export function rememberPasswords(root = document) {
  for (const field of root.querySelectorAll('input[type="password"]')) knownPasswords.add(field);
}

// A field named "elements" would hide the form's own property.
const elementsOf = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get;

/** The form a field is in, or everything around it on sites that do not use one. */
export const scopeOf = (field) => field.form ?? field.getRootNode();
const inputs = (scope) =>
  [...(scope instanceof HTMLFormElement ? elementsOf.call(scope) : scope.querySelectorAll("input"))].filter((f) => f instanceof HTMLInputElement && usable(f));
export const passwordFields = (scope) => inputs(scope).filter(isPassword);

/** Every password field on the page, also inside web components. */
export function findPasswords(root = document) {
  return [...root.querySelectorAll("*")].flatMap((e) => (e instanceof HTMLInputElement ? (usable(e) && isPassword(e) ? [e] : []) : e.shadowRoot ? findPasswords(e.shadowRoot) : []));
}

/**
 * The fields that take a new password. A change-password form also has the current one,
 * which must be neither overwritten by a suggestion nor saved as the new password.
 */
export function newPasswordFields(scope) {
  const fields = passwordFields(scope);
  const marked = fields.filter((f) => hint(f).includes("new-password"));
  if (marked.length > 0) return marked;
  const rest = fields.filter((f) => !hint(f).includes("current-password"));
  if (rest.length < fields.length) return rest;
  const startsWithCurrent = fields.length >= 3 || (fields.length === 2 && /(current|old|existing)/.test(`${words(fields[0])} ${[...(fields[0].labels ?? [])].map((l) => l.textContent).join(" ").toLowerCase()}`));
  return startsWithCurrent ? fields.slice(1) : fields;
}

export function usernameField(scope, password) {
  const names = inputs(scope).filter(isName);
  const marked = names.find((f) => hint(f).includes("username")) ?? names.find((f) => hint(f).includes("email") || f.type === "email");
  if (marked || !password) return marked ?? null;
  return names.filter((f) => f.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1) ?? null;
}

/** "sure", "maybe" or "no". Many log-in pages say "new-password" only to stop autofill. */
function isSignUp(scope, field) {
  const fresh = newPasswordFields(scope);
  if (fresh.length === 0) return "no";
  if (passwordFields(scope).length >= 2) return "sure";
  if (/(sign[\s-_]?up|register|create[\s-_]?(an[\s-_]?)?account|new[\s-_]?account)/.test(words(scope, field))) return "sure";
  return hint(fresh[0]).includes("new-password") ? "maybe" : "no";
}

/** The first page of a log-in that asks for the password on the next one. */
function isFirstStep(scope, field) {
  if (hint(field).includes("username")) return true;
  if (field.type !== "email" && !/(user|email|login)/.test(words(field))) return false;
  const about = `${location.pathname} ${words(scope, field)}`.toLowerCase();
  return /(log[\s-_]?in|sign[\s-_]?in|auth(?!or)|identifier|sso)/.test(about) && !/(sign[\s-_]?up|register|subscri|newsletter|search)/.test(about);
}

/**
 * What to offer at a field:
 *   "new"       make a password
 *   "maybe-new" a saved login if there is one, else make a password
 *   "login"     a saved login
 *   "username"  the first step of a log-in that asks for the password later
 */
export function purposeOf(field) {
  const scope = scopeOf(field);
  if (isPassword(field)) {
    if (!newPasswordFields(scope).includes(field)) return "login";
    return { sure: "new", maybe: "maybe-new", no: "login" }[isSignUp(scope, field)];
  }
  if (!isName(field)) return null;
  const [password] = passwordFields(scope);
  if (!password) return isFirstStep(scope, field) ? "username" : null;
  return isSignUp(scope, password) !== "sure" && usernameField(scope, password) === field ? "login" : null;
}

/** The name typed on the first page of a log-in that has two. */
export function typedFirstStep(scope) {
  const field = inputs(scope).find((f) => f.value && purposeOf(f) === "username");
  return field?.value.trim() || null;
}

/** What was typed in a form: the new password if it asks for one. */
export function typedLogin(scope) {
  const filled = (fields) => fields.map((f) => f.value).find(Boolean);
  const password = filled(newPasswordFields(scope)) || filled(passwordFields(scope));
  // An unlabeled 3- or 4-digit masked value may be a card code.
  return password && !/^\s*\d{3,4}\s*$/.test(password) ? { username: usernameField(scope, passwordFields(scope)[0])?.value.trim() ?? "", password } : null;
}

// Check every target first. Set all values before dispatching events so an input
// handler cannot redirect the second half of a fill or cause a partial overwrite.
export function fillFields(pairs) {
  const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  for (const [field, value] of pairs) set.call(field, value);
  for (const [field] of pairs) {
    field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }
}

// Allow switching accounts after clearing a password we filled. Never remember
// passwords here, or replace a username entered by the user or another manager.
const filledNames = new WeakMap();
export function fillLogin(scope, { username, password }, at, usernameOnly = false) {
  const passwords = passwordFields(scope);
  const target = passwords.includes(at) ? at : (passwords.find((f) => !hint(f).includes("new-password")) ?? passwords[0]);
  const name = usernameOnly ? at : usernameField(scope, target);
  if (usernameOnly ? !usable(name) || !isName(name) : !target) return { success: false };
  const switchName = !usernameOnly && !target.value && name && filledNames.get(name) === name.value && username;
  if ((name?.value && name.value !== username && !switchName) ||
      (!usernameOnly && target.value && target.value !== password)) {
    return { success: false, occupied: true };
  }
  const pairs = [];
  if (name && username && name.value !== username) {
    pairs.push([name, username]);
    filledNames.set(name, username);
  }
  if (!usernameOnly && password && !target.value) pairs.push([target, password]);
  fillFields(pairs);
  return { success: true };
}
