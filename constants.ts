export const DENOMINATIONS: number[] = [500, 200, 100, 50, 20, 10, 1];

export const COMPANY_NAMES: string[] = [
  "ASHIRVAD", "CHARGE", "BXU2", "CHOLA", "CMS", "COMMISSION", "DELIVERY", "DIGAMBER",
  "FINOVA", "FLIPKART", "FUSION", "IMPS", "KOTAK", "LNT", "M-CASH", "MEESHO",
  "NA", "NEFT", "ODH", "RETURN M-CASH", "SATIN", "SATYA", "SWABHIMAN", "TOP UP", "TVS",
  "UJJIVAN", "UNITY SMALL", "XPREES BEES"
];

export const LOCATIONS: string[] = [
  "KXU", "BXU", "RMU", "RDP"
];

const ALI_ENTERPRISES_LOGO =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0%25' stop-color='%234338CA'/><stop offset='100%25' stop-color='%237C3AED'/></linearGradient></defs><rect width='64' height='64' rx='16' fill='url(%23g)'/><text x='32' y='41' text-anchor='middle' font-family='Arial,sans-serif' font-weight='900' font-size='26' fill='white'>AE</text></svg>";

const REALPAY_LOGO =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><defs><linearGradient id='r' x1='0' y1='0' x2='1' y2='1'><stop offset='0%25' stop-color='%230EA5E9'/><stop offset='100%25' stop-color='%232563EB'/></linearGradient></defs><rect width='64' height='64' rx='16' fill='url(%23r)'/><text x='32' y='41' text-anchor='middle' font-family='Arial,sans-serif' font-weight='900' font-size='26' fill='white'>RP</text></svg>";

export const BANK_LOGOS: Record<string, string> = {
  "A K": "/assets/bank-icon.png",
  "S A": "/assets/bank-icon.png",
  "M A": "/assets/bank-icon.png",
  "ALI ENTERPRISES": ALI_ENTERPRISES_LOGO,
  "LAXMAN": "https://upload.wikimedia.org/wikipedia/commons/3/3a/Airtel_logo-01.png",
  "SACHIN": "/assets/bank-icon.png",
  "SPICE": "https://www.spicemoney.com/wp-content/themes/spicemoney/images/logo.png",
  "FINO": "/assets/fino-logo.png",
  "AXIS": "/assets/axis-logo.png",
  "BOB": "/assets/bob-logo.png",
  "REALPAY": REALPAY_LOGO,
};

export const BANK_NAMES: string[] = Object.keys(BANK_LOGOS);

export const UPI_BANK_NAMES: string[] = [
  "ALI ENTERPRISES",
  "A K",
  "S A",
  "M A",
  "SACHIN",
  "LAXMAN",
  "FINO",
  "REALPAY",
  "SPICE"
];

export const CASH_BANK_NAMES: string[] = [
  "ALI ENTERPRISES",
  "AXIS",
  "BOB",
  "S A",
  "M A",
  "A K",
  "SACHIN",
  "LAXMAN",
  "FINO",
  "REALPAY",
  "SPICE"
];
