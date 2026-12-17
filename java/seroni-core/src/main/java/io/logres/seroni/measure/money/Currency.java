package io.logres.seroni.measure.money;

import io.logres.seroni.measure.Data;
import io.logres.seroni.measure.MeasureException;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;

/**
 * An ISO 4217 alphabetic code and its minor units (ZAR 2, JPY 0, BHD 3). The table is
 * {@code conformance/measure/iso4217.json}, embedded; both languages read the same file. The wire
 * form is the code as a string.
 *
 * @param code three upper-case letters, in the table
 */
public record Currency(String code) {

  private static final Pattern SHAPE = Pattern.compile("[A-Z]{3}");

  /** The embedded table: code to minor units. */
  private static final Map<String, Integer> TABLE = load();

  // ISO 4217 currencies from the embedded conformance/measure/iso4217.json table.
  /** ISO 4217 {@code ADP} (0 minor units). */
  public static final Currency ADP = new Currency("ADP");
  /** ISO 4217 {@code AED} (2 minor units). */
  public static final Currency AED = new Currency("AED");
  /** ISO 4217 {@code AFA} (2 minor units). */
  public static final Currency AFA = new Currency("AFA");
  /** ISO 4217 {@code AFN} (2 minor units). */
  public static final Currency AFN = new Currency("AFN");
  /** ISO 4217 {@code ALL} (2 minor units). */
  public static final Currency ALL = new Currency("ALL");
  /** ISO 4217 {@code AMD} (2 minor units). */
  public static final Currency AMD = new Currency("AMD");
  /** ISO 4217 {@code ANG} (2 minor units). */
  public static final Currency ANG = new Currency("ANG");
  /** ISO 4217 {@code AOA} (2 minor units). */
  public static final Currency AOA = new Currency("AOA");
  /** ISO 4217 {@code ARS} (2 minor units). */
  public static final Currency ARS = new Currency("ARS");
  /** ISO 4217 {@code ATS} (2 minor units). */
  public static final Currency ATS = new Currency("ATS");
  /** ISO 4217 {@code AUD} (2 minor units). */
  public static final Currency AUD = new Currency("AUD");
  /** ISO 4217 {@code AWG} (2 minor units). */
  public static final Currency AWG = new Currency("AWG");
  /** ISO 4217 {@code AYM} (2 minor units). */
  public static final Currency AYM = new Currency("AYM");
  /** ISO 4217 {@code AZM} (2 minor units). */
  public static final Currency AZM = new Currency("AZM");
  /** ISO 4217 {@code AZN} (2 minor units). */
  public static final Currency AZN = new Currency("AZN");
  /** ISO 4217 {@code BAM} (2 minor units). */
  public static final Currency BAM = new Currency("BAM");
  /** ISO 4217 {@code BBD} (2 minor units). */
  public static final Currency BBD = new Currency("BBD");
  /** ISO 4217 {@code BDT} (2 minor units). */
  public static final Currency BDT = new Currency("BDT");
  /** ISO 4217 {@code BEF} (0 minor units). */
  public static final Currency BEF = new Currency("BEF");
  /** ISO 4217 {@code BGL} (2 minor units). */
  public static final Currency BGL = new Currency("BGL");
  /** ISO 4217 {@code BGN} (2 minor units). */
  public static final Currency BGN = new Currency("BGN");
  /** ISO 4217 {@code BHD} (3 minor units). */
  public static final Currency BHD = new Currency("BHD");
  /** ISO 4217 {@code BIF} (0 minor units). */
  public static final Currency BIF = new Currency("BIF");
  /** ISO 4217 {@code BMD} (2 minor units). */
  public static final Currency BMD = new Currency("BMD");
  /** ISO 4217 {@code BND} (2 minor units). */
  public static final Currency BND = new Currency("BND");
  /** ISO 4217 {@code BOB} (2 minor units). */
  public static final Currency BOB = new Currency("BOB");
  /** ISO 4217 {@code BOV} (2 minor units). */
  public static final Currency BOV = new Currency("BOV");
  /** ISO 4217 {@code BRL} (2 minor units). */
  public static final Currency BRL = new Currency("BRL");
  /** ISO 4217 {@code BSD} (2 minor units). */
  public static final Currency BSD = new Currency("BSD");
  /** ISO 4217 {@code BTN} (2 minor units). */
  public static final Currency BTN = new Currency("BTN");
  /** ISO 4217 {@code BWP} (2 minor units). */
  public static final Currency BWP = new Currency("BWP");
  /** ISO 4217 {@code BYB} (0 minor units). */
  public static final Currency BYB = new Currency("BYB");
  /** ISO 4217 {@code BYN} (2 minor units). */
  public static final Currency BYN = new Currency("BYN");
  /** ISO 4217 {@code BYR} (0 minor units). */
  public static final Currency BYR = new Currency("BYR");
  /** ISO 4217 {@code BZD} (2 minor units). */
  public static final Currency BZD = new Currency("BZD");
  /** ISO 4217 {@code CAD} (2 minor units). */
  public static final Currency CAD = new Currency("CAD");
  /** ISO 4217 {@code CDF} (2 minor units). */
  public static final Currency CDF = new Currency("CDF");
  /** ISO 4217 {@code CHE} (2 minor units). */
  public static final Currency CHE = new Currency("CHE");
  /** ISO 4217 {@code CHF} (2 minor units). */
  public static final Currency CHF = new Currency("CHF");
  /** ISO 4217 {@code CHW} (2 minor units). */
  public static final Currency CHW = new Currency("CHW");
  /** ISO 4217 {@code CLF} (4 minor units). */
  public static final Currency CLF = new Currency("CLF");
  /** ISO 4217 {@code CLP} (0 minor units). */
  public static final Currency CLP = new Currency("CLP");
  /** ISO 4217 {@code CNY} (2 minor units). */
  public static final Currency CNY = new Currency("CNY");
  /** ISO 4217 {@code COP} (2 minor units). */
  public static final Currency COP = new Currency("COP");
  /** ISO 4217 {@code COU} (2 minor units). */
  public static final Currency COU = new Currency("COU");
  /** ISO 4217 {@code CRC} (2 minor units). */
  public static final Currency CRC = new Currency("CRC");
  /** ISO 4217 {@code CSD} (2 minor units). */
  public static final Currency CSD = new Currency("CSD");
  /** ISO 4217 {@code CUC} (2 minor units). */
  public static final Currency CUC = new Currency("CUC");
  /** ISO 4217 {@code CUP} (2 minor units). */
  public static final Currency CUP = new Currency("CUP");
  /** ISO 4217 {@code CVE} (2 minor units). */
  public static final Currency CVE = new Currency("CVE");
  /** ISO 4217 {@code CYP} (2 minor units). */
  public static final Currency CYP = new Currency("CYP");
  /** ISO 4217 {@code CZK} (2 minor units). */
  public static final Currency CZK = new Currency("CZK");
  /** ISO 4217 {@code DEM} (2 minor units). */
  public static final Currency DEM = new Currency("DEM");
  /** ISO 4217 {@code DJF} (0 minor units). */
  public static final Currency DJF = new Currency("DJF");
  /** ISO 4217 {@code DKK} (2 minor units). */
  public static final Currency DKK = new Currency("DKK");
  /** ISO 4217 {@code DOP} (2 minor units). */
  public static final Currency DOP = new Currency("DOP");
  /** ISO 4217 {@code DZD} (2 minor units). */
  public static final Currency DZD = new Currency("DZD");
  /** ISO 4217 {@code EEK} (2 minor units). */
  public static final Currency EEK = new Currency("EEK");
  /** ISO 4217 {@code EGP} (2 minor units). */
  public static final Currency EGP = new Currency("EGP");
  /** ISO 4217 {@code ERN} (2 minor units). */
  public static final Currency ERN = new Currency("ERN");
  /** ISO 4217 {@code ESP} (0 minor units). */
  public static final Currency ESP = new Currency("ESP");
  /** ISO 4217 {@code ETB} (2 minor units). */
  public static final Currency ETB = new Currency("ETB");
  /** ISO 4217 {@code EUR} (2 minor units). */
  public static final Currency EUR = new Currency("EUR");
  /** ISO 4217 {@code FIM} (2 minor units). */
  public static final Currency FIM = new Currency("FIM");
  /** ISO 4217 {@code FJD} (2 minor units). */
  public static final Currency FJD = new Currency("FJD");
  /** ISO 4217 {@code FKP} (2 minor units). */
  public static final Currency FKP = new Currency("FKP");
  /** ISO 4217 {@code FRF} (2 minor units). */
  public static final Currency FRF = new Currency("FRF");
  /** ISO 4217 {@code GBP} (2 minor units). */
  public static final Currency GBP = new Currency("GBP");
  /** ISO 4217 {@code GEL} (2 minor units). */
  public static final Currency GEL = new Currency("GEL");
  /** ISO 4217 {@code GHC} (2 minor units). */
  public static final Currency GHC = new Currency("GHC");
  /** ISO 4217 {@code GHS} (2 minor units). */
  public static final Currency GHS = new Currency("GHS");
  /** ISO 4217 {@code GIP} (2 minor units). */
  public static final Currency GIP = new Currency("GIP");
  /** ISO 4217 {@code GMD} (2 minor units). */
  public static final Currency GMD = new Currency("GMD");
  /** ISO 4217 {@code GNF} (0 minor units). */
  public static final Currency GNF = new Currency("GNF");
  /** ISO 4217 {@code GRD} (0 minor units). */
  public static final Currency GRD = new Currency("GRD");
  /** ISO 4217 {@code GTQ} (2 minor units). */
  public static final Currency GTQ = new Currency("GTQ");
  /** ISO 4217 {@code GWP} (2 minor units). */
  public static final Currency GWP = new Currency("GWP");
  /** ISO 4217 {@code GYD} (2 minor units). */
  public static final Currency GYD = new Currency("GYD");
  /** ISO 4217 {@code HKD} (2 minor units). */
  public static final Currency HKD = new Currency("HKD");
  /** ISO 4217 {@code HNL} (2 minor units). */
  public static final Currency HNL = new Currency("HNL");
  /** ISO 4217 {@code HRK} (2 minor units). */
  public static final Currency HRK = new Currency("HRK");
  /** ISO 4217 {@code HTG} (2 minor units). */
  public static final Currency HTG = new Currency("HTG");
  /** ISO 4217 {@code HUF} (2 minor units). */
  public static final Currency HUF = new Currency("HUF");
  /** ISO 4217 {@code IDR} (2 minor units). */
  public static final Currency IDR = new Currency("IDR");
  /** ISO 4217 {@code IEP} (2 minor units). */
  public static final Currency IEP = new Currency("IEP");
  /** ISO 4217 {@code ILS} (2 minor units). */
  public static final Currency ILS = new Currency("ILS");
  /** ISO 4217 {@code INR} (2 minor units). */
  public static final Currency INR = new Currency("INR");
  /** ISO 4217 {@code IQD} (3 minor units). */
  public static final Currency IQD = new Currency("IQD");
  /** ISO 4217 {@code IRR} (2 minor units). */
  public static final Currency IRR = new Currency("IRR");
  /** ISO 4217 {@code ISK} (0 minor units). */
  public static final Currency ISK = new Currency("ISK");
  /** ISO 4217 {@code ITL} (0 minor units). */
  public static final Currency ITL = new Currency("ITL");
  /** ISO 4217 {@code JMD} (2 minor units). */
  public static final Currency JMD = new Currency("JMD");
  /** ISO 4217 {@code JOD} (3 minor units). */
  public static final Currency JOD = new Currency("JOD");
  /** ISO 4217 {@code JPY} (0 minor units). */
  public static final Currency JPY = new Currency("JPY");
  /** ISO 4217 {@code KES} (2 minor units). */
  public static final Currency KES = new Currency("KES");
  /** ISO 4217 {@code KGS} (2 minor units). */
  public static final Currency KGS = new Currency("KGS");
  /** ISO 4217 {@code KHR} (2 minor units). */
  public static final Currency KHR = new Currency("KHR");
  /** ISO 4217 {@code KMF} (0 minor units). */
  public static final Currency KMF = new Currency("KMF");
  /** ISO 4217 {@code KPW} (2 minor units). */
  public static final Currency KPW = new Currency("KPW");
  /** ISO 4217 {@code KRW} (0 minor units). */
  public static final Currency KRW = new Currency("KRW");
  /** ISO 4217 {@code KWD} (3 minor units). */
  public static final Currency KWD = new Currency("KWD");
  /** ISO 4217 {@code KYD} (2 minor units). */
  public static final Currency KYD = new Currency("KYD");
  /** ISO 4217 {@code KZT} (2 minor units). */
  public static final Currency KZT = new Currency("KZT");
  /** ISO 4217 {@code LAK} (2 minor units). */
  public static final Currency LAK = new Currency("LAK");
  /** ISO 4217 {@code LBP} (2 minor units). */
  public static final Currency LBP = new Currency("LBP");
  /** ISO 4217 {@code LKR} (2 minor units). */
  public static final Currency LKR = new Currency("LKR");
  /** ISO 4217 {@code LRD} (2 minor units). */
  public static final Currency LRD = new Currency("LRD");
  /** ISO 4217 {@code LSL} (2 minor units). */
  public static final Currency LSL = new Currency("LSL");
  /** ISO 4217 {@code LTL} (2 minor units). */
  public static final Currency LTL = new Currency("LTL");
  /** ISO 4217 {@code LUF} (0 minor units). */
  public static final Currency LUF = new Currency("LUF");
  /** ISO 4217 {@code LVL} (2 minor units). */
  public static final Currency LVL = new Currency("LVL");
  /** ISO 4217 {@code LYD} (3 minor units). */
  public static final Currency LYD = new Currency("LYD");
  /** ISO 4217 {@code MAD} (2 minor units). */
  public static final Currency MAD = new Currency("MAD");
  /** ISO 4217 {@code MDL} (2 minor units). */
  public static final Currency MDL = new Currency("MDL");
  /** ISO 4217 {@code MGA} (2 minor units). */
  public static final Currency MGA = new Currency("MGA");
  /** ISO 4217 {@code MGF} (0 minor units). */
  public static final Currency MGF = new Currency("MGF");
  /** ISO 4217 {@code MKD} (2 minor units). */
  public static final Currency MKD = new Currency("MKD");
  /** ISO 4217 {@code MMK} (2 minor units). */
  public static final Currency MMK = new Currency("MMK");
  /** ISO 4217 {@code MNT} (2 minor units). */
  public static final Currency MNT = new Currency("MNT");
  /** ISO 4217 {@code MOP} (2 minor units). */
  public static final Currency MOP = new Currency("MOP");
  /** ISO 4217 {@code MRO} (2 minor units). */
  public static final Currency MRO = new Currency("MRO");
  /** ISO 4217 {@code MRU} (2 minor units). */
  public static final Currency MRU = new Currency("MRU");
  /** ISO 4217 {@code MTL} (2 minor units). */
  public static final Currency MTL = new Currency("MTL");
  /** ISO 4217 {@code MUR} (2 minor units). */
  public static final Currency MUR = new Currency("MUR");
  /** ISO 4217 {@code MVR} (2 minor units). */
  public static final Currency MVR = new Currency("MVR");
  /** ISO 4217 {@code MWK} (2 minor units). */
  public static final Currency MWK = new Currency("MWK");
  /** ISO 4217 {@code MXN} (2 minor units). */
  public static final Currency MXN = new Currency("MXN");
  /** ISO 4217 {@code MXV} (2 minor units). */
  public static final Currency MXV = new Currency("MXV");
  /** ISO 4217 {@code MYR} (2 minor units). */
  public static final Currency MYR = new Currency("MYR");
  /** ISO 4217 {@code MZM} (2 minor units). */
  public static final Currency MZM = new Currency("MZM");
  /** ISO 4217 {@code MZN} (2 minor units). */
  public static final Currency MZN = new Currency("MZN");
  /** ISO 4217 {@code NAD} (2 minor units). */
  public static final Currency NAD = new Currency("NAD");
  /** ISO 4217 {@code NGN} (2 minor units). */
  public static final Currency NGN = new Currency("NGN");
  /** ISO 4217 {@code NIO} (2 minor units). */
  public static final Currency NIO = new Currency("NIO");
  /** ISO 4217 {@code NLG} (2 minor units). */
  public static final Currency NLG = new Currency("NLG");
  /** ISO 4217 {@code NOK} (2 minor units). */
  public static final Currency NOK = new Currency("NOK");
  /** ISO 4217 {@code NPR} (2 minor units). */
  public static final Currency NPR = new Currency("NPR");
  /** ISO 4217 {@code NZD} (2 minor units). */
  public static final Currency NZD = new Currency("NZD");
  /** ISO 4217 {@code OMR} (3 minor units). */
  public static final Currency OMR = new Currency("OMR");
  /** ISO 4217 {@code PAB} (2 minor units). */
  public static final Currency PAB = new Currency("PAB");
  /** ISO 4217 {@code PEN} (2 minor units). */
  public static final Currency PEN = new Currency("PEN");
  /** ISO 4217 {@code PGK} (2 minor units). */
  public static final Currency PGK = new Currency("PGK");
  /** ISO 4217 {@code PHP} (2 minor units). */
  public static final Currency PHP = new Currency("PHP");
  /** ISO 4217 {@code PKR} (2 minor units). */
  public static final Currency PKR = new Currency("PKR");
  /** ISO 4217 {@code PLN} (2 minor units). */
  public static final Currency PLN = new Currency("PLN");
  /** ISO 4217 {@code PTE} (0 minor units). */
  public static final Currency PTE = new Currency("PTE");
  /** ISO 4217 {@code PYG} (0 minor units). */
  public static final Currency PYG = new Currency("PYG");
  /** ISO 4217 {@code QAR} (2 minor units). */
  public static final Currency QAR = new Currency("QAR");
  /** ISO 4217 {@code ROL} (0 minor units). */
  public static final Currency ROL = new Currency("ROL");
  /** ISO 4217 {@code RON} (2 minor units). */
  public static final Currency RON = new Currency("RON");
  /** ISO 4217 {@code RSD} (2 minor units). */
  public static final Currency RSD = new Currency("RSD");
  /** ISO 4217 {@code RUB} (2 minor units). */
  public static final Currency RUB = new Currency("RUB");
  /** ISO 4217 {@code RUR} (2 minor units). */
  public static final Currency RUR = new Currency("RUR");
  /** ISO 4217 {@code RWF} (0 minor units). */
  public static final Currency RWF = new Currency("RWF");
  /** ISO 4217 {@code SAR} (2 minor units). */
  public static final Currency SAR = new Currency("SAR");
  /** ISO 4217 {@code SBD} (2 minor units). */
  public static final Currency SBD = new Currency("SBD");
  /** ISO 4217 {@code SCR} (2 minor units). */
  public static final Currency SCR = new Currency("SCR");
  /** ISO 4217 {@code SDD} (2 minor units). */
  public static final Currency SDD = new Currency("SDD");
  /** ISO 4217 {@code SDG} (2 minor units). */
  public static final Currency SDG = new Currency("SDG");
  /** ISO 4217 {@code SEK} (2 minor units). */
  public static final Currency SEK = new Currency("SEK");
  /** ISO 4217 {@code SGD} (2 minor units). */
  public static final Currency SGD = new Currency("SGD");
  /** ISO 4217 {@code SHP} (2 minor units). */
  public static final Currency SHP = new Currency("SHP");
  /** ISO 4217 {@code SIT} (2 minor units). */
  public static final Currency SIT = new Currency("SIT");
  /** ISO 4217 {@code SKK} (2 minor units). */
  public static final Currency SKK = new Currency("SKK");
  /** ISO 4217 {@code SLE} (2 minor units). */
  public static final Currency SLE = new Currency("SLE");
  /** ISO 4217 {@code SLL} (2 minor units). */
  public static final Currency SLL = new Currency("SLL");
  /** ISO 4217 {@code SOS} (2 minor units). */
  public static final Currency SOS = new Currency("SOS");
  /** ISO 4217 {@code SRD} (2 minor units). */
  public static final Currency SRD = new Currency("SRD");
  /** ISO 4217 {@code SRG} (2 minor units). */
  public static final Currency SRG = new Currency("SRG");
  /** ISO 4217 {@code SSP} (2 minor units). */
  public static final Currency SSP = new Currency("SSP");
  /** ISO 4217 {@code STD} (2 minor units). */
  public static final Currency STD = new Currency("STD");
  /** ISO 4217 {@code STN} (2 minor units). */
  public static final Currency STN = new Currency("STN");
  /** ISO 4217 {@code SVC} (2 minor units). */
  public static final Currency SVC = new Currency("SVC");
  /** ISO 4217 {@code SYP} (2 minor units). */
  public static final Currency SYP = new Currency("SYP");
  /** ISO 4217 {@code SZL} (2 minor units). */
  public static final Currency SZL = new Currency("SZL");
  /** ISO 4217 {@code THB} (2 minor units). */
  public static final Currency THB = new Currency("THB");
  /** ISO 4217 {@code TJS} (2 minor units). */
  public static final Currency TJS = new Currency("TJS");
  /** ISO 4217 {@code TMM} (2 minor units). */
  public static final Currency TMM = new Currency("TMM");
  /** ISO 4217 {@code TMT} (2 minor units). */
  public static final Currency TMT = new Currency("TMT");
  /** ISO 4217 {@code TND} (3 minor units). */
  public static final Currency TND = new Currency("TND");
  /** ISO 4217 {@code TOP} (2 minor units). */
  public static final Currency TOP = new Currency("TOP");
  /** ISO 4217 {@code TPE} (0 minor units). */
  public static final Currency TPE = new Currency("TPE");
  /** ISO 4217 {@code TRL} (0 minor units). */
  public static final Currency TRL = new Currency("TRL");
  /** ISO 4217 {@code TRY} (2 minor units). */
  public static final Currency TRY = new Currency("TRY");
  /** ISO 4217 {@code TTD} (2 minor units). */
  public static final Currency TTD = new Currency("TTD");
  /** ISO 4217 {@code TWD} (2 minor units). */
  public static final Currency TWD = new Currency("TWD");
  /** ISO 4217 {@code TZS} (2 minor units). */
  public static final Currency TZS = new Currency("TZS");
  /** ISO 4217 {@code UAH} (2 minor units). */
  public static final Currency UAH = new Currency("UAH");
  /** ISO 4217 {@code UGX} (0 minor units). */
  public static final Currency UGX = new Currency("UGX");
  /** ISO 4217 {@code USD} (2 minor units). */
  public static final Currency USD = new Currency("USD");
  /** ISO 4217 {@code USN} (2 minor units). */
  public static final Currency USN = new Currency("USN");
  /** ISO 4217 {@code USS} (2 minor units). */
  public static final Currency USS = new Currency("USS");
  /** ISO 4217 {@code UYI} (0 minor units). */
  public static final Currency UYI = new Currency("UYI");
  /** ISO 4217 {@code UYU} (2 minor units). */
  public static final Currency UYU = new Currency("UYU");
  /** ISO 4217 {@code UZS} (2 minor units). */
  public static final Currency UZS = new Currency("UZS");
  /** ISO 4217 {@code VEB} (2 minor units). */
  public static final Currency VEB = new Currency("VEB");
  /** ISO 4217 {@code VED} (2 minor units). */
  public static final Currency VED = new Currency("VED");
  /** ISO 4217 {@code VEF} (2 minor units). */
  public static final Currency VEF = new Currency("VEF");
  /** ISO 4217 {@code VES} (2 minor units). */
  public static final Currency VES = new Currency("VES");
  /** ISO 4217 {@code VND} (0 minor units). */
  public static final Currency VND = new Currency("VND");
  /** ISO 4217 {@code VUV} (0 minor units). */
  public static final Currency VUV = new Currency("VUV");
  /** ISO 4217 {@code WST} (2 minor units). */
  public static final Currency WST = new Currency("WST");
  /** ISO 4217 {@code XAD} (2 minor units). */
  public static final Currency XAD = new Currency("XAD");
  /** ISO 4217 {@code XAF} (0 minor units). */
  public static final Currency XAF = new Currency("XAF");
  /** ISO 4217 {@code XCD} (2 minor units). */
  public static final Currency XCD = new Currency("XCD");
  /** ISO 4217 {@code XCG} (2 minor units). */
  public static final Currency XCG = new Currency("XCG");
  /** ISO 4217 {@code XOF} (0 minor units). */
  public static final Currency XOF = new Currency("XOF");
  /** ISO 4217 {@code XPF} (0 minor units). */
  public static final Currency XPF = new Currency("XPF");
  /** ISO 4217 {@code YER} (2 minor units). */
  public static final Currency YER = new Currency("YER");
  /** ISO 4217 {@code YUM} (2 minor units). */
  public static final Currency YUM = new Currency("YUM");
  /** ISO 4217 {@code ZAR} (2 minor units). */
  public static final Currency ZAR = new Currency("ZAR");
  /** ISO 4217 {@code ZMK} (2 minor units). */
  public static final Currency ZMK = new Currency("ZMK");
  /** ISO 4217 {@code ZMW} (2 minor units). */
  public static final Currency ZMW = new Currency("ZMW");
  /** ISO 4217 {@code ZWD} (2 minor units). */
  public static final Currency ZWD = new Currency("ZWD");
  /** ISO 4217 {@code ZWG} (2 minor units). */
  public static final Currency ZWG = new Currency("ZWG");
  /** ISO 4217 {@code ZWL} (2 minor units). */
  public static final Currency ZWL = new Currency("ZWL");
  /** ISO 4217 {@code ZWN} (2 minor units). */
  public static final Currency ZWN = new Currency("ZWN");
  /** ISO 4217 {@code ZWR} (2 minor units). */
  public static final Currency ZWR = new Currency("ZWR");

  /**
   * Checks the code against the table.
   *
   * @throws MeasureException {@code CURRENCY_UNKNOWN} when the code is not in the table
   */
  public Currency {
    if (!SHAPE.matcher(code).matches() || !TABLE.containsKey(code)) {
      throw new MeasureException(MeasureException.CURRENCY_UNKNOWN, "unknown currency code");
    }
  }

  /**
   * The currency with a code.
   *
   * @param code for example {@code ZAR}
   * @return the currency
   * @throws MeasureException {@code CURRENCY_UNKNOWN}
   */
  public static Currency of(String code) {
    return new Currency(code);
  }

  /**
   * The number of minor-unit digits: ZAR 2, JPY 0, BHD 3.
   *
   * @return the digits after the decimal point of the smallest unit
   */
  public int minorUnits() {
    return Objects.requireNonNull(TABLE.get(code));
  }

  /**
   * The JDK's currency, for interop.
   *
   * @return the {@link java.util.Currency} with the same code
   */
  public java.util.Currency toJdk() {
    return java.util.Currency.getInstance(code);
  }

  @Override
  public String toString() {
    return code;
  }

  private static Map<String, Integer> load() {
    Map<String, Integer> m = new HashMap<>();
    for (Object o : Data.array(Data.object(Data.read("iso4217.json")).get("currencies"))) {
      Map<?, ?> c = Data.object(o);
      m.put(Data.string(c, "code"), Data.integer(c, "minorUnits"));
    }
    return Map.copyOf(m);
  }
}
