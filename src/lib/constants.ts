/**
 * Client-safe shared constants (importable from both browser and server code).
 * Kept free of any server-only imports (no db engine imports).
 */

export const MEASUREMENTS = [
  'piece', 'kg', 'g', 'liter', 'ml', 'box', 'pack', 'meter', 'cm', 'roll', 'bottle', 'carton',
] as const

export type Measurement = typeof MEASUREMENTS[number]

// ─── Ethiopian Tax System (ታክስ) — 10 tax types ──────────────
// The 10 tax types of the Ethiopian tax system, Amharic + English. Seeded per
// enterprise as TaxConfig rows (migrations/004_tax_module.sql); rates, names,
// descriptions and the enabled/applicable-to-POS toggles are editable per
// enterprise afterwards. rates are percentages; PAYE bands are stored as JSON.

export interface EthiopianTaxDef {
  taxKey: string
  nameEn: string
  nameAm: string
  category: 'direct' | 'indirect'
  description: string
  rate: number
  rateMode: 'flat' | 'progressive'
  bandsJson: string | null
  appliesToSale: boolean
  sortOrder: number
  isEnabled: boolean
}

export const ETHIOPIAN_TAXES: EthiopianTaxDef[] = [
  {
    taxKey: 'paye',
    nameEn: 'Salary & Wages Income Tax (PAYE)',
    nameAm: 'የደመወዝ ገቢ ግብር',
    category: 'direct',
    description:
      'Employment income tax withheld monthly by employers under Income Tax Proclamation No. 979/2016 as amended by Proclamation No. 1285/2020. Rates are progressive across six monthly salary bands, from 0% up to 35%. Not collected at the POS.',
    rate: 0,
    rateMode: 'progressive',
    bandsJson: '[{"upto":2084,"rate":0},{"upto":3200,"rate":10},{"upto":5200,"rate":15},{"upto":7900,"rate":20},{"upto":10900,"rate":25},{"upto":null,"rate":35}]',
    appliesToSale: false,
    sortOrder: 1,
    isEnabled: true,
  },
  {
    taxKey: 'business_income',
    nameEn: 'Business Income Tax',
    nameAm: 'የንግድ ሥራ ገቢ ግብር',
    category: 'direct',
    description:
      'Tax on the profit of any business activity under Income Tax Proclamation No. 979/2016. Bodies pay 30%; individuals are taxed progressively up to 35% on annual taxable income. Not collected at the POS.',
    rate: 30,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: false,
    sortOrder: 2,
    isEnabled: true,
  },
  {
    taxKey: 'rental_income',
    nameEn: 'House & Building Rental Income Tax',
    nameAm: 'የቤት ኪራይ ገቢ ግብር',
    category: 'direct',
    description:
      'Tax on income from the rental of buildings under Income Tax Proclamation No. 979/2016. Bodies pay 15% and individuals 30% of the taxable rental income. Not collected at the POS.',
    rate: 15,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: false,
    sortOrder: 3,
    isEnabled: true,
  },
  {
    taxKey: 'other_income',
    nameEn: 'Other Incomes Tax',
    nameAm: 'የሌሎች ገቢዎች ግብር',
    category: 'direct',
    description:
      'Withholding tax on interest, dividends and royalties under Income Tax Proclamation No. 979/2016 as amended by Proclamation No. 1285/2020: dividends 10%, royalties 5% and interest 10%. Not collected at the POS.',
    rate: 10,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: false,
    sortOrder: 4,
    isEnabled: true,
  },
  {
    taxKey: 'corporate_profit',
    nameEn: 'Corporate Profit Tax',
    nameAm: 'የኩባንያ ትርፍ ግብር',
    category: 'direct',
    description:
      'Flat 30% tax on the taxable profit of bodies corporate under Income Tax Proclamation No. 979/2016. Not collected at the POS.',
    rate: 30,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: false,
    sortOrder: 5,
    isEnabled: true,
  },
  {
    taxKey: 'vat',
    nameEn: 'Value Added Tax (VAT)',
    nameAm: 'ተጨማሪ እሴት ታክስ (VAT)',
    category: 'indirect',
    description:
      'Value Added Tax on taxable supplies under VAT Proclamation No. 285/2002 as amended. The standard rate is 15%, charged by registered persons on the sale of goods and services. Applicable at the POS.',
    rate: 15,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: true,
    sortOrder: 6,
    isEnabled: true,
  },
  {
    taxKey: 'excise',
    nameEn: 'Excise Tax',
    nameAm: 'ምርጫ ታክስ',
    category: 'indirect',
    description:
      'Excise tax on selected goods under Excise Tax Proclamation No. 1183/2020. Rates vary by schedule item; the 10% default can be overridden per transaction. Applicable at the POS.',
    rate: 10,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: true,
    sortOrder: 7,
    isEnabled: true,
  },
  {
    taxKey: 'customs_duty',
    nameEn: 'Customs Duty',
    nameAm: 'ጉምሩክ ታክስ',
    category: 'indirect',
    description:
      'Customs duty on imported goods under the Customs Proclamation, with rates from 0% to 35% according to the tariff schedule. Collected at the border, not at the POS.',
    rate: 30,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: false,
    sortOrder: 8,
    isEnabled: true,
  },
  {
    taxKey: 'stamp_duty',
    nameEn: 'Stamp Duty',
    nameAm: 'ስታምፕ ታክስ',
    category: 'indirect',
    description:
      'Stamp duty of 1% on certain documents and legal instruments under the Stamp Duty Proclamation No. 110/1998. Charged on the instrument, not at the POS.',
    rate: 1,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: false,
    sortOrder: 9,
    isEnabled: true,
  },
  {
    taxKey: 'surtax',
    nameEn: 'Surtax',
    nameAm: 'ሰርታክስ',
    category: 'indirect',
    description:
      'Surtax of 10% on selected imported goods under the Surtax Proclamation No. 133/2007. Disabled by default; enable it at the POS only for surtaxed goods.',
    rate: 10,
    rateMode: 'flat',
    bandsJson: null,
    appliesToSale: true,
    sortOrder: 10,
    isEnabled: false,
  },
]
