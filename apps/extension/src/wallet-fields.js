// Only explicit HTML autocomplete tokens, only in a single visible checkout form.
// Security codes are a separate, opt-in value from the toolbar editor only.
export const addressFields = [
  ["name", "Full name"], ["address-line1", "Street address"], ["address-line2", "Apartment or suite"],
  ["address-level2", "City"], ["address-level1", "State or region"], ["postal-code", "Postal code"],
  ["country", "Country code"], ["tel", "Phone"], ["email", "Email"],
];
export const cardFields = [
  ["cc-name", "Name on card"], ["cc-number", "Card number"], ["cc-exp", "Expires (MM/YY)"],
];

export function cleanItem(kind, input) {
  if (!["card", "address"].includes(kind)) throw new Error("Choose a card or address.");
  const fields = kind === "card" ? cardFields : addressFields;
  const item = { kind };
  for (const [key] of fields) {
    item[key] = String(input[key] ?? "").trim();
    if (item[key].length > 160) throw new Error("Use at most 160 characters per field.");
  }
  if (kind === "card") {
    item["cc-number"] = item["cc-number"].replace(/[ -]/g, "");
    if (!/^\d{12,19}$/.test(item["cc-number"])) throw new Error("Check the card number.");
    if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(item["cc-exp"])) throw new Error("Enter the expiration as MM/YY.");
    if (input.securityCode !== undefined) {
      if (typeof input.securityCode !== "string" || !/^\d{3,4}$/.test(input.securityCode)) {
        throw new Error("Enter a 3 or 4 digit security code.");
      }
      item.securityCode = input.securityCode;
    }
  } else if (!item["address-line1"] || !item["address-level2"]) {
    throw new Error("Enter the street and city.");
  }
  return item;
}

export function forFill(item, purpose, includeCode = false) {
  const { securityCode, ...clean } = cleanItem(item.kind, item);
  if (includeCode) {
    if (!securityCode || purpose !== "billing") throw new Error("No saved security code.");
    clean["cc-csc"] = securityCode;
  }
  // Send only values relevant to this explicit request. No keys, other records or vault identifiers.
  if (item.kind === "card") {
    const [mm, yy] = clean["cc-exp"].split("/");
    clean["cc-exp-month"] = mm;
    clean["cc-exp-year"] = "20" + yy;
  } else {
    clean["street-address"] = [clean["address-line1"], clean["address-line2"]].filter(Boolean).join("\n");
  }
  return { ...clean, purpose };
}
