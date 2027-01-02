import { z, type ZodSchema } from 'zod';
import { weatherSchemas } from './weather.schema';
import { cryptoSchemas } from './crypto.schema';
import { polymarketSchemas } from './polymarket.schema';
import { aviasalesSchemas } from './aviasales.schema';
import { sabreSchemas } from './sabre.schema';
import { amadeusSchemas } from './amadeus.schema';
import { hyperliquidSchemas } from './hyperliquid.schema';
import { asterdexSchemas } from './asterdex.schema';
import { foursquareSchemas } from './foursquare.schema';
import { ticketmasterSchemas } from './ticketmaster.schema';
import { tmdbSchemas } from './tmdb.schema';
import { healthSchemas } from './health.schema';
import { financeSchemas } from './finance.schema';
import { musicSchemas } from './music.schema';
import { jobsSchemas } from './jobs.schema';
import { educationSchemas } from './education.schema';
import { geoSchemas } from './geo.schema';
import { aipushSchemas } from './aipush.schema';
import { diffbotSchemas } from './diffbot.schema';
import { whoisxmlSchemas } from './whoisxml.schema';
import { spoonacularSchemas } from './spoonacular.schema';
import { nasaSchemas } from './nasa.schema';
import { smithsonianSchemas } from './smithsonian.schema';
import { jplSchemas } from './jpl.schema';
import { malaysiagovSchemas } from './malaysiagov.schema';
import { censusmapperSchemas } from './censusmapper.schema';
import { epaaqsSchemas } from './epaaqs.schema';
import { soilSchemas } from './soil.schema';
import { rawgSchemas } from './rawg.schema';
import { igdbSchemas } from './igdb.schema';
import { qrserverSchemas } from './qrserver.schema';
import { upcitemdbSchemas } from './upcitemdb.schema';
import { ipapiSchemas } from './ipapi.schema';
import { usgsEarthquakeSchemas } from './usgs-earthquake.schema';
import { jikanSchemas } from './jikan.schema';
import { openlibrarySchemas } from './openlibrary.schema';
import { zerobounceSchemas } from './zerobounce.schema';
import { walkscoreSchemas } from './walkscore.schema';
import { usrealestateSchemas } from './usrealestate.schema';
import { serperSchemas } from './serper.schema';
import { tavilySchemas } from './tavily.schema';
import { perplexitySchemas } from './perplexity.schema';
import { exaSchemas } from './exa.schema';
import { newsdataSchemas } from './newsdata.schema';
import { finnhubSchemas } from './finnhub.schema';
import { ocrspaceSchemas } from './ocrspace.schema';
import { regulationsSchemas } from './regulations.schema';
import { mastodonSchemas } from './mastodon.schema';
import { stabilitySchemas } from './stability.schema';
import { twilioSchemas } from './twilio.schema';
import { telnyxSchemas } from './telnyx.schema';
import { swpcSchemas } from './swpc.schema';
import { bibleSchemas } from './bible.schema';
import { gutendexSchemas } from './gutendex.schema';
import { librivoxSchemas } from './librivox.schema';
import { tatoebaSchemas } from './tatoeba.schema';
import { locSchemas } from './loc.schema';
import { ukpoliceSchemas } from './ukpolice.schema';
import { brasilapiSchemas } from './brasilapi.schema';
import { ibgeSchemas } from './ibge.schema';
import { bcbSchemas } from './bcb.schema';
import { eurostatSchemas } from './eurostat.schema';
import { statisticsDenmarkSchemas } from './statistics-denmark.schema';
import { datagovsgSchemas } from './datagovsg.schema';
import { airnowSchemas } from './airnow.schema';
import { npsSchemas } from './nps.schema';
import { eiaSchemas } from './eia.schema';
import { fecSchemas } from './fec.schema';
import { langblySchemas } from './langbly.schema';
import { apisportsSchemas } from './apisports.schema';
import { apiflashSchemas } from './apiflash.schema';
import { timeapiSchemas } from './timeapi.schema';
import { gdeltSchemas } from './gdelt.schema';
import { nwsSchemas } from './nws.schema';
import { exchangerateSchemas } from './exchangerate.schema';
import { shortioSchemas } from './shortio.schema';
import { calendarificSchemas } from './calendarific.schema';
import { nagerdateSchemas } from './nagerdate.schema';
import { sslcheckerSchemas } from './sslchecker.schema';
import { nhtsaSchemas } from './nhtsa.schema';
import { restcountriesSchemas } from './restcountries.schema';
import { openfoodfactsSchemas } from './openfoodfacts.schema';
import { openbeautyfactsSchemas } from './openbeautyfacts.schema';
import { randomuserSchemas } from './randomuser.schema';
import { iqairSchemas } from './iqair.schema';
import { fatsecretSchemas } from './fatsecret.schema';
import { hunterSchemas } from './hunter.schema';
import { autodevSchemas } from './autodev.schema';
import { geocodioSchemas } from './geocodio.schema';
import { podcastindexSchemas } from './podcastindex.schema';
import { api2pdfSchemas } from './api2pdf.schema';
import { convertapiSchemas } from './convertapi.schema';
import { europeanaSchemas } from './europeana.schema';
import { articSchemas } from './artic.schema';
import { blueskySchemas } from './bluesky.schema';
import { edgarSchemas } from './edgar.schema';
import { companiesHouseSchemas } from './companies-house.schema';
import { gleifSchemas } from './gleif.schema';
import { assemblyaiSchemas } from './assemblyai.schema';
import { vatcomplySchemas } from './vatcomply.schema';
import { namesiloSchemas } from './namesilo.schema';
import { clinicaltrialsSchemas } from './clinicaltrials.schema';
import { absSchemas } from './abs.schema';
import { telegramSchemas } from './telegram.schema';
import { pexelsSchemas } from './pexels.schema';
import { firmsSchemas } from './firms.schema';
import { resendSchemas } from './resend.schema';
import { fedregisterSchemas } from './fedregister.schema';
import { courtlistenerSchemas } from './courtlistener.schema';
import { fdicSchemas } from './fdic.schema';
import { diseaseSchemas } from './disease.schema';
import { whoSchemas } from './who.schema';
import { gdacsSchemas } from './gdacs.schema';
import { rateapiSchemas } from './rateapi.schema';
import { twitterapiSchemas } from './twitterapi.schema';
import { currentsSchemas } from './currents.schema';
import { ibanapiSchemas } from './ibanapi.schema';
import { pubchemSchemas } from './pubchem.schema';
import { openchargemapSchemas } from './openchargemap.schema';
import { ipqsSchemas } from './ipqs.schema';
import { accountSchemas } from './account.schema';
import { platformSchemas } from './platform.schema';
import { apibaseSchemas } from './apibase.schema';
import { rcsbSchemas } from './rcsb.schema';
import { nhtsaSafetySchemas } from './nhtsa-safety.schema';
import { cactusSchemas } from './cactus.schema';
import { trackingSchemas } from './17track.schema';
import { materialsProjectSchemas } from './materials-project.schema';
import { auddSchemas } from './audd.schema';
import { listennotesSchemas } from './listennotes.schema';
import { threatintelSchemas } from './threatintel.schema';
import { marketcheckSchemas } from './marketcheck.schema';
import { zyteSchemas } from './zyte.schema';
import { judge0Schemas } from './judge0.schema';
import { weatherapiSchemas } from './weatherapi.schema';
import { shipengineSchemas } from './shipengine.schema';
import { postcodesIoSchemas } from './postcodes-io.schema';
import { dhlSchemas } from './dhl.schema';
import { adzunaSchemas } from './adzuna.schema';
import { zippopotamusSchemas } from './zippopotamus.schema';
import { balldontlieSchemas } from './balldontlie.schema';
import { theirstackSchemas } from './theirstack.schema';
import { joobleSchemas } from './jooble.schema';
import { arbeitnowSchemas } from './arbeitnow.schema';
import { reedSchemas } from './reed.schema';
import { remotiveSchemas } from './remotive.schema';
import { canopySchemas } from './canopy.schema';
import { spiderSchemas } from './spider.schema';
import { imgflipSchemas } from './imgflip.schema';
import { cocktaildbSchemas } from './cocktaildb.schema';
import { githubApiSchemas } from './github-api.schema';
import { wikidataSchemas } from './wikidata.schema';
import { dictionarySchemas } from './dictionary.schema';
import { noaaSchemas } from './noaa.schema';
import { whoisjsonSchemas } from './whoisjson.schema';
import { npmSchemas } from './npm.schema';
import { osvSchemas } from './osv.schema';
import { censusSchemas } from './census.schema';
import { usaspendingSchemas } from './usaspending.schema';
import { samSchemas } from './sam.schema';
import { femaSchemas } from './fema.schema';
import { pypiSchemas } from './pypi.schema';
import { gbifSchemas } from './gbif.schema';
import { congressSchemas } from './congress.schema';
import { depsdevSchemas } from './depsdev.schema';
import { epaSchemas } from './epa.schema';
import { nceiSchemas } from './ncei.schema';
import { climateSchemas } from './climate.schema';
import { quickchartSchemas } from './quickchart.schema';
import { figiSchemas } from './figi.schema';
import { usnoSchemas } from './usno.schema';
import { wgerSchemas } from './wger.schema';
import { emailVerifySchemas } from './email-verify.schema';
import { solarSchemas } from './solar.schema';
import { issSchemas } from './iss.schema';
import { hfSchemas } from './hf.schema';
import { waterSchemas } from './water.schema';
import { worldbankSchemas } from './worldbank.schema';
import { cdcSchemas } from './cdc.schema';
import { dblpSchemas } from './dblp.schema';
import { tidesSchemas } from './tides.schema';
import { metSchemas } from './met.schema';
import { rijksSchemas } from './rijks.schema';
import { cmaSchemas } from './cma.schema';
import { razorpayifscSchemas } from './razorpayifsc.schema';
import { lichessSchemas } from './lichess.schema';
import { chesscomSchemas } from './chesscom.schema';
import { awcSchemas } from './awc.schema';
import { ukfsaSchemas } from './ukfsa.schema';
import { govukSchemas } from './govuk.schema';
import { scbSchemas } from './scb.schema';
import { irctcSchemas } from './irctc.schema';
import { nvdSchemas } from './nvd.schema';
import { usajobsSchemas } from './usajobs.schema';
import { nrelSchemas } from './nrel.schema';
import { opendotaSchemas } from './opendota.schema';
import { checkwxSchemas } from './checkwx.schema';
import { avwxSchemas } from './avwx.schema';
import { nihreporterSchemas } from './nihreporter.schema';
import { fccSchemas } from './fcc.schema';
import { nasaexoplanetSchemas } from './nasaexoplanet.schema';
import { unsdgSchemas } from './unsdg.schema';
import { dataciteSchemas } from './datacite.schema';
import { ssbnorwaySchemas } from './ssbnorway.schema';
import { overpassSchemas } from './overpass.schema';
import { zenodoSchemas } from './zenodo.schema';
import { nasantrsSchemas } from './nasantrs.schema';
import { cernopendataSchemas } from './cernopendata.schema';
import { celestrakSchemas } from './celestrak.schema';
import { eonetSchemas } from './eonet.schema';
import { rxnormSchemas } from './rxnorm.schema';
import { mygeneSchemas } from './mygene.schema';
import { myvariantSchemas } from './myvariant.schema';
import { mychemSchemas } from './mychem.schema';
import { droughtMonitorSchemas } from './drought-monitor.schema';
import { europepmcSchemas } from './europepmc.schema';
import { rorSchemas } from './ror.schema';
import { catalogueOfLifeSchemas } from './catalogue-of-life.schema';
import { opencontextSchemas } from './opencontext.schema';
import { wtoSchemas } from './wto.schema';
import { inseeSchemas } from './insee.schema';
import { bhlSchemas } from './bhl.schema';
import { gfwSchemas } from './gfw.schema';
import { openstatesSchemas } from './openstates.schema';
import { vamSchemas } from './vam.schema';
import { pharmgkbSchemas } from './pharmgkb.schema';
import { brregSchemas } from './brreg.schema';
import { wormsSchemas } from './worms.schema';
import { bankofcanadaSchemas } from './bankofcanada.schema';
import { opensensemapSchemas } from './opensensemap.schema';
import { openfdaDevicesSchemas } from './openfda-devices.schema';
import { fdaOpenFdaSchemas } from './fda-openfda.schema';
import { marineSchemas } from './marine.schema';
import { mfapiSchemas } from './mfapi.schema';
import { sdwisSchemas } from './sdwis.schema';
import { blsMacroSchemas } from './bls-macro.schema';
import { mbtaTransitSchemas } from './mbta-transit.schema';
import { unhcrSchemas } from './unhcr.schema';
import { geonamesSchemas } from './geonames.schema';
import { carbonIntensityUkSchemas } from './carbon-intensity-uk.schema';
import { opentopoDataSchemas } from './opentopodata.schema';
import { metNorwaySchemas } from './met-norway.schema';
import { frankfurterSchemas } from './frankfurter.schema';
import { sunrisesunsetSchemas } from './sunrisesunset.schema';
import { pokeapiSchemas } from './pokeapi.schema';
import { samuniSchemas } from './samuni.schema';
import { tvmazeSchemas } from './tvmaze.schema';
import { hackernewsSchemas } from './hackernews.schema';
import { hnalgoliaSchemas } from './hnalgolia.schema';
import { wikipediaSchemas } from './wikipedia.schema';
import { irailSchemas } from './irail.schema';
import { norgesbankSchemas } from './norgesbank.schema';
import { swissfsoSchemas } from './swissfso.schema';
import { treasuryfiscalSchemas } from './treasuryfiscal.schema';
import { usdamarsSchemas } from './usdamars.schema';
import { adsbdbSchemas } from './adsbdb.schema';
import { faoSchemas } from './fao.schema';
import { onsUkStatsSchemas } from './ons-uk-stats.schema';
import { comtradeSchemas } from './comtrade.schema';
import { lmprSchemas } from './lmpr.schema';
import { treasuryDirectSchemas } from './treasurydirect.schema';
import { opentopographySchemas } from './opentopography.schema';
import { oecdStatsSchemas } from './oecd-stats.schema';
import { bisStatsSchemas } from './bis-stats.schema';
import { statcanSchemas } from './statcan.schema';
import { fbiSchemas } from './fbi.schema';
import { swissnbmSchemas } from './swissnbm.schema';
import { eurostat2Schemas } from './eurostat2.schema';
import { abrSchemas } from './abr.schema';
import { banxicoSchemas } from './banxico.schema';
import { beaSchemas } from './bea.schema';
import { africaSchemas } from './africa.schema';
import { hfInferenceSchemas } from './hf_inference.schema';
import { unhabitatSchemas } from './unhabitat.schema';
import { cordisSchemas } from './cordis.schema';
import { irenaSchemas } from './irena.schema';
import { doajSchemas } from './doaj.schema';
import { clevelandArtSchemas } from './cleveland-art.schema';
import { uniprotSchemas } from './uniprot.schema';
import { biomodelsSchemas } from './biomodels.schema';
import { openmeteoaqSchemas } from './openmeteoaq.schema';
import { usgsHansVolcanoSchemas } from './usgs-hans-volcano.schema';
import { usgsNwisSchemas } from './usgs-nwis.schema';
import { whoGhoSchemas } from './who-gho.schema';
import { delphiSchemas } from './delphi.schema';
import { nlmIcd11Schemas } from './nlm-icd11.schema';
import { cmsSchemas } from './cms.schema';
import { cpscSchemas } from './cpsc.schema';
import { nrcSchemas } from './nrc.schema';
import { btsTransportSchemas } from './bts-transport.schema';
import { cdcChronicSchemas } from './cdc-chronic.schema';
import { openskySchemas } from './opensky.schema';
import { coopsSchemas } from './coops.schema';
import { tflSchemas } from './tfl.schema';
import { nbiSchemas } from './nbi.schema';
import { brightskySchemas } from './brightsky.schema';
import { statfinSchemas } from './statfin.schema';
import { dbnomicsSchemas } from './dbnomics.schema';
import { smhiSchemas } from './smhi.schema';
import { dplaSchemas } from './dpla.schema';
import { aviationweatherSchemas } from './aviationweather.schema';
import { obisSchemas } from './obis.schema';
import { echoSchemas } from './echo.schema';
import { nasaCmrSchemas } from './nasa-cmr.schema';
import { chemblSchemas } from './chembl.schema';
import { medlineplusSchemas } from './medlineplus.schema';
import { orphadataSchemas } from './orphadata.schema';
import { cbsNetherlandsSchemas } from './cbs-netherlands.schema';
import { adbkidbSchemas } from './adbkidb.schema';
import { opentdbSchemas } from './opentdb.schema';
import { jolpicaF1Schemas } from './jolpica-f1.schema';
import { thesportsdbSchemas } from './thesportsdb.schema';
import { eurLexSchemas } from './eurlex.schema';
import { euParliamentSchemas } from './eu-parliament.schema';
import { uklegislationSchemas } from './uklegislation.schema';
import { ofacSchemas } from './ofac.schema';
import { postcodeJapanSchemas } from './postcode-japan.schema';
import { p2pquakeSchemas } from './p2pquake.schema';
import { jmaBosaiSchemas } from './jma-bosai.schema';
import { destatisSchemas } from './destatis.schema';
import { ecbRatesSchemas } from './ecb-rates.schema';
import { ineSchemas } from './ine.schema';
import { ineChileSchemas } from './ine-chile.schema';
import { crossrefSchemas } from './crossref.schema';
import { unpaywallSchemas } from './unpaywall.schema';
import { wikimediaCommonsSchemas } from './wikimedia-commons.schema';
import { standardEbooksSchemas } from './standard-ebooks.schema';
import { indecGeorefSchemas } from './indec-georef.schema';
import { indecArgentinaSchemas } from './indec-argentina.schema';
import { noaaFisheriesStatsSchemas } from './noaa-fisheries-stats.schema';
import { witsTradeSchemas } from './wits-trade.schema';
import { enviroatlasSchemas } from './enviroatlas.schema';
import { federalRegisterSchemas } from './federalregister.schema';
import { ensemblSchemas } from './ensembl.schema';
import { cfpbComplaintsSchemas } from './cfpb-complaints.schema';
import { emscSchemas } from './emsc.schema';
import { cveMitreSchemas } from './cve-mitre.schema';
import { usgsMrdsSchemas } from './usgs-mrds.schema';
import { paleoclimateSchemas } from './paleoclimate.schema';
import { plosSearchSchemas } from './plos-search.schema';
import { nsfAwardsSchemas } from './nsf-awards.schema';
import { usgsNationalMapSchemas } from './usgs-nationalmap.schema';
import { secEdgarSchemas } from './sec-edgar.schema';
import { usgsEpqsSchemas } from './usgs-epqs.schema';
import { currentuvindexSchemas } from './currentuvindex.schema';
import { gusPolandSchemas } from './gus-poland.schema';
import { inaturalistSchemas } from './inaturalist.schema';
import { figshareSchemas } from './figshare.schema';
import { openaireSchemas } from './openaire.schema';
import { gebcoSchemas } from './gebco.schema';
import { ebiMetagenomicsSchemas } from './ebi-metagenomics.schema';
import { imfSchemas } from './imf.schema';
import { ecdcSurveillanceSchemas } from './ecdc-surveillance.schema';
import { transportRestSchemas } from './transport-rest.schema';
import { meteostatSchemas } from './meteostat.schema';
import { copernicusSentinelSchemas } from './copernicus-sentinel.schema';
import { oecdDataSchemas } from './oecd-data.schema';
import { worldBankCckpSchemas } from './world-bank-cckp.schema';
import { geoboundariesSchemas } from './geoboundaries.schema';
import { wikimediaAnalyticsSchemas } from './wikimedia-analytics.schema';
import { bankOfEnglandSchemas } from './bank-of-england.schema';
import { crossrefDataCitationsSchemas } from './crossref-datacitations.schema';
import { wikimediaRestSchemas } from './wikimedia-rest.schema';
import { freetogameSchemas } from './freetogame.schema';
import { duckduckgoSchemas } from './duckduckgo.schema';
import { hdxSchemas } from './hdx.schema';
import { globalHealthCovidSchemas } from './global-health-covid.schema';
import { malariaAtlasSchemas } from './malaria-atlas.schema';
import { openCanadaSchemas } from './open-canada.schema';
import { dataEuropaSchemas } from './data-europa.schema';
import { macrostratSchemas } from './macrostrat.schema';
import { geodivaSchemas } from './geodiva.schema';
import { launchLibrary2Schemas } from './launch-library-2.schema';
import { socrataSchemas } from './socrata.schema';
import { ncbiEutilsSchemas } from './ncbi-eutils.schema';
import { hdxHapiSchemas } from './hdx-hapi.schema';
import { geonetNzSchemas } from './geonet-nz.schema';
import { bgsOgcApiSchemas } from './bgs-ogcapi.schema';
import { ilostatSchemas } from './ilostat.schema';
import { auDataGovSchemas } from './au-data-gov.schema';
import { ukhsaDashboardSchemas } from './ukhsa-dashboard.schema';
import { eaHydrologySchemas } from './ea-hydrology.schema';
import { statbelSchemas } from './statbel.schema';
import { istatSchemas } from './istat.schema';
import { mscGeometSchemas } from './msc-geomet.schema';
import { inePortugalSchemas } from './ine-portugal.schema';
import { bundesbankTimeseriesSchemas } from './bundesbank-timeseries.schema';
import { ineSpainSchemas } from './ine-spain.schema';
import { czsoSchemas } from './czso.schema';
import { statistikAustriaSchemas } from './statistik-austria.schema';
import { hungaryKshSchemas } from './hungary-ksh.schema';
import { slovakiaStatisticsSchemas } from './slovakia-statistics.schema';
import { latviaStatisticsSchemas } from './latvia-statistics.schema';
import { icelandStatisticsSchemas } from './iceland-statistics.schema';
import { estoniaStatisticsSchemas } from './estonia-statistics.schema';
import { estatJapanDashboardSchemas } from './estat-japan-dashboard.schema';
import { wmoWeatherSchemas } from './wmo-weather.schema';
import { unescoDataSchemas } from './unesco-data.schema';
import { deviceSchemas } from './device.schema';
import { openalexSchemas } from './openalex.schema';
import { semanticscholarSchemas } from './semanticscholar.schema';
import { sepaScotlandSchemas } from './sepa-scotland.schema';
import { denmarkEnergidataserviceSchemas } from './denmark-energidataservice.schema';
import { ukLandregistryPricepaidSchemas } from './uk-landregistry-pricepaid.schema';
import { hathitrustDigitalSchemas } from './hathitrust-digital.schema';
import { netherlandsPdokKadasterSchemas } from './netherlands-pdok-kadaster.schema';
import { norwayKartverketStedsnavnSchemas } from './norway-kartverket-stedsnavn.schema';
import { ukEaFloodMonitoringSchemas } from './uk-ea-flood-monitoring.schema';
import { dogceoSchemas } from './dogceo.schema';
import { nominatimOsmSchemas } from './nominatim-osm.schema';
import { archiveorgSchemas } from './archiveorg.schema';
import { openbrewerySchemas } from './openbrewery.schema';
import { dataUsaSchemas } from './data-usa.schema';
import { fbiwantedSchemas } from './fbiwanted.schema';
import { itistaxonomySchemas } from './itistaxonomy.schema';
import { orcidSchemas } from './orcid.schema';

// T-0655: Inferrail Web Read (upstream-paid pilot; the adapter forwards `url` as the query string).
const inferrailSchemas: Record<string, ZodSchema> = {
  'inferrail.read_page': z
    .object({
      url: z
        .string()
        .url()
        .max(2048)
        .regex(/^https?:\/\//)
        .describe('Public http(s) URL of the web page to read (e.g. "https://example.com/")'),
    })
    .strip(),
};

// T-1155: Agent Exchange (upstream-paid, GET; the adapter forwards each field as a query parameter).
// The seller states no max length for `brand` or `category`: 100 characters each is APIbase's own
// bound, and so is the refusal of a blank value. The provider answers 402 even without `brand` or
// `category`, so both are required here, before any payment. `market` has no default here: when it
// is absent nothing is sent and the provider applies its own default (us).
const agentExchangeSchemas: Record<string, ZodSchema> = {
  'agentexchange.brand_check': z
    .object({
      brand: z.string().trim().min(1).max(100).describe('Brand name to check (e.g. "Notion")'),
      category: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .describe(
          'Product category the buyer questions are about (e.g. "note-taking apps"). Do not write the brand name here: the provider keeps the brand out of the model request, and a brand written in this field reaches the model.',
        ),
      market: z
        .enum(['us', 'uk', 'de', 'jp', 'kr', 'fr', 'es', 'br', 'in'])
        .optional()
        .describe('Market of the buyer questions; when omitted the provider uses us'),
    })
    .strip(),
  // T-1313: the lower bounds of the optional truck fields and the required `chain` are APIbase's own
  // rules. No default is written here: an absent optional field is not sent and the provider applies
  // its own.
  'agentexchange.truck_cpm': z
    .object({
      annual_miles: z
        .number()
        .finite()
        .gt(0)
        .describe('Miles driven per year, above 0 (e.g. 110000)'),
      truck_payment_mo: z
        .number()
        .finite()
        .min(0)
        .optional()
        .describe('Truck payment in USD per month; when omitted the provider uses 2200'),
      insurance_mo: z
        .number()
        .finite()
        .min(0)
        .optional()
        .describe('Insurance in USD per month; when omitted the provider uses 1100'),
      other_mo: z
        .number()
        .finite()
        .min(0)
        .optional()
        .describe(
          'Other costs in USD per month, such as permits; when omitted the provider uses 500',
        ),
      fuel_price: z
        .number()
        .finite()
        .gt(0)
        .optional()
        .describe(
          'Diesel price in USD per gallon; when omitted the provider uses the latest EIA U.S. on-highway diesel price',
        ),
      mpg: z
        .number()
        .finite()
        .min(0.1)
        .optional()
        .describe('Miles per gallon; when omitted the provider uses 6.5'),
      maintenance_cpm: z
        .number()
        .finite()
        .min(0)
        .optional()
        .describe('Maintenance in USD per mile; when omitted the provider uses 0.18'),
      tires_cpm: z
        .number()
        .finite()
        .min(0)
        .optional()
        .describe('Tires in USD per mile; when omitted the provider uses 0.04'),
    })
    .strip(),
  'agentexchange.block_number': z
    .object({
      chain: z
        .enum(['base', 'ethereum', 'optimism', 'polygon', 'gnosis'])
        .describe('Chain to read: base, ethereum, optimism, polygon or gnosis'),
    })
    .strip(),
};

// T-0934: Edge Signals and Pathmint (upstream-paid, GET; the adapter forwards each field as a query
// parameter). `.strip()` drops the provider's `address` / `contract` aliases and any other key. The
// seller states no format or max length for `token` and no max length for `url`: 0x + 40 hex (42
// characters) and 2048 are APIbase's own bounds. `chain` has no default here: when it is absent
// nothing is sent and the provider applies its own default (base).
const edgeReportSchemas: Record<string, ZodSchema> = {
  'edgesignals.token_verdict': z
    .object({
      token: z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .describe(
          'ERC-20 token contract address: 0x followed by 40 hex characters (e.g. "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")',
        ),
      chain: z
        .enum(['base', 'ethereum', 'bsc', 'arbitrum', 'optimism', 'polygon'])
        .optional()
        .describe('Chain of the token contract; when omitted the provider uses base'),
    })
    .strip(),
  'pathmint.listing_check': z
    .object({
      url: z
        .string()
        .url()
        .max(2048)
        .regex(/^https:\/\//)
        .describe(
          'https URL of the x402 resource whose listed price is compared with its live 402 (e.g. "https://api.exa.ai/search")',
        ),
    })
    .strip(),
};

// T-1120: Space Command Kits (upstream-paid, GET; the adapter forwards each field as a query
// parameter). The provider answers a sample token when `address` is absent, so it is required here.
// It also asks for payment for an ecosystem outside its five, so the enum refuses that before any
// payment. `.strip()` drops every other key, including the provider's `lang`.
const spaceCommandSchemas: Record<string, ZodSchema> = {
  'scktokenrisk.token_risk': z
    .object({
      address: z
        .string()
        .max(42)
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .describe(
          'Token contract address: 0x followed by 40 hex characters (e.g. "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")',
        ),
    })
    .strip(),
  'sckdnsaudit.email_security_audit': z
    .object({
      domain: z
        .string()
        .min(1)
        .max(253)
        .describe('Bare domain name, without scheme or path (e.g. "apibase.pro")'),
    })
    .strip(),
  'sckcvecheck.package_cve_check': z
    .object({
      ecosystem: z
        .enum(['npm', 'PyPI', 'Go', 'crates.io', 'Maven'])
        .describe('Package ecosystem, spelled exactly as listed (case-sensitive)'),
      package: z
        .string()
        .min(1)
        .max(214)
        .describe('Package name as written in its ecosystem (e.g. "lodash")'),
      version: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Exact package version (e.g. "4.17.20"); omit it to look up the whole package'),
    })
    .strip(),
};

// T-1274: PNL (upstream-paid, GET; the adapter forwards each field as a query parameter). The bounds
// (the three periods, 1 to 20 entries, the market pattern) are the provider's. Requiring `window` is
// APIbase's own rule: the provider would use 7d without it. No default is written here: an absent
// optional field is not sent and the provider applies its own. `.strip()` drops every other key.
const pnlSchemas: Record<string, ZodSchema> = {
  'pnl.hyperliquid_top_traders': z
    .object({
      window: z.enum(['24h', '7d', '30d']).describe('Ranking period: 24h, 7d or 30d'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe('Number of traders to return, 1 to 20; when omitted the provider uses 20'),
      market: z
        .string()
        .regex(/^[A-Za-z0-9:]{1,24}$/)
        .optional()
        .describe(
          'Market symbol as PNL names it, letters, digits and colon, at most 24 characters (e.g. "BTC"); with a market, the traders with the largest open positions in it come first',
        ),
    })
    .strip(),
  'pnl.perps_ultra_leaderboard': z
    .object({
      window: z.enum(['24h', '7d', '30d']).describe('Ranking period: 24h, 7d or 30d'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe('Number of traders to return, 1 to 20; when omitted the provider uses 20'),
    })
    .strip(),
};

// T-1312: RICHTEG (upstream-paid, GET; the adapter forwards each field as a query parameter).
// APIbase's own rules: the length bounds, the alpha-2 form of `country` and `countries`, the required
// `from` and `to` of journey_plan and the three object rules (`.refine`). The object rules exist
// because the provider's 402 comes before its check of the input (measured 2026-12-30), so a call it
// cannot answer is refused here, before any payment. No default is written here: an absent optional
// field is not sent and the provider applies its own. Not wired: from_id, to_id, planning, domain and
// free_trial; `.strip()` drops them and every other key.
const RICHTEG_MODES =
  /^(tram|metro|rail|bus|ferry|cable_tram|aerial_lift|funicular|trolleybus|monorail)(,(tram|metro|rail|bus|ferry|cable_tram|aerial_lift|funicular|trolleybus|monorail))*$/;

const richtegSchemas: Record<string, ZodSchema> = {
  'richteg.journey_plan': z
    .object({
      from: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .describe(
          'Origin stop, station or city (e.g. "Praha hl.n." or "Vienna"); a city means its main station',
        ),
      to: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .describe('Destination stop, station or city (e.g. "Salzburg")'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe(
          'Departure date YYYY-MM-DD in Europe/Prague time; when omitted the provider uses today',
        ),
      time: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .optional()
        .describe(
          'Earliest departure HH:MM in Europe/Prague time; when omitted the provider uses now for today and 00:00 for another date',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe(
          'Number of connections, 1 to 5; when omitted the provider uses 3. One answer can be tens of kilobytes, so send 1 when one connection is enough',
        ),
      mode: z
        .string()
        .regex(RICHTEG_MODES)
        .optional()
        .describe(
          'Allowed modes, comma-separated: tram, metro, rail, bus, ferry, cable_tram, aerial_lift, funicular, trolleybus, monorail; walking is always allowed',
        ),
    })
    .strip(),
  'richteg.company_lookup': z
    .object({
      name: z
        .string()
        .trim()
        .min(2)
        .max(120)
        .optional()
        .describe(
          "Company name; send country with it. The provider allows a search by a person's name only to vet a business counterparty (terms: https://richteg.com/terms/)",
        ),
      country: z
        .string()
        .regex(/^[A-Za-z]{2}$/)
        .optional()
        .describe(
          'ISO 3166-1 alpha-2 country of the registered seat (e.g. "CZ"); needed with registry_id, recommended with name',
        ),
      registry_id: z
        .string()
        .trim()
        .min(1)
        .max(40)
        .optional()
        .describe(
          'National registry id as the register writes it (e.g. Czech IČO "00177041"); send country with it',
        ),
      vat_id: z
        .string()
        .regex(/^[A-Za-z]{2}[A-Za-z0-9]{2,14}$/)
        .optional()
        .describe(
          'VAT id with its country prefix (e.g. "CZ00177041"); the provider reads it for CZ, FR, BE, FI, NO, LV, HR, RO and BG',
        ),
      lei: z
        .string()
        .regex(/^[A-Za-z0-9]{18}[0-9]{2}$/)
        .optional()
        .describe('LEI code, 20 characters'),
    })
    .strip()
    .refine((v) => [v.name, v.registry_id, v.vat_id, v.lei].some((x) => x !== undefined), {
      message: 'Send name, registry_id, vat_id or lei',
    })
    .refine((v) => v.registry_id === undefined || v.country !== undefined, {
      message: 'registry_id needs country',
    }),
  'richteg.vignettes': z
    .object({
      countries: z
        .string()
        .regex(/^[A-Za-z]{2}(,[A-Za-z]{2}){0,11}$/)
        .optional()
        .describe(
          'Countries on the route in order, ISO 3166-1 alpha-2, comma-separated (e.g. "CZ,SK,HU"); instead of from and to',
        ),
      from: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe('Town where the trip begins (e.g. "Prague"); with to, instead of countries'),
      to: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe('Town where the trip ends (e.g. "Split")'),
      via: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .optional()
        .describe('Towns on the way, separated by semicolons (e.g. "Vienna;Graz")'),
      start: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('First day on toll roads, YYYY-MM-DD; when omitted the provider uses today'),
      end: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe(
          'Last day on toll roads, YYYY-MM-DD; when omitted the provider uses the first day',
        ),
      vehicle: z
        .enum(['car', 'motorcycle'])
        .optional()
        .describe('car means up to 3.5 t; when omitted the provider uses car'),
      cz_fuel: z
        .enum(['standard', 'cng', 'biomethane', 'plugin_hybrid', 'electric'])
        .optional()
        .describe('Czech eco discount class; when omitted the provider uses standard'),
      si_class: z
        .enum(['2A', '2B'])
        .optional()
        .describe('Slovenian toll class; when omitted the provider uses 2A'),
      ro_class: z
        .enum(['electric', 'euro6', 'euro4_5', 'euro0_3'])
        .optional()
        .describe('Emission class for Romania; when omitted the provider uses euro6'),
    })
    .strip()
    .refine((v) => v.countries !== undefined || (v.from !== undefined && v.to !== undefined), {
      message: 'Send countries, or from and to',
    }),
};

// T-1242: LastWin Studio AI (upstream-paid, GET; the adapter forwards each field as a query
// parameter). A call without `domain`, without `anchor` / `days` / `calendars` or without `zones` is
// answered and charged for the seller's own sample input, so those fields are required here, before
// any payment. APIbase's own bounds: the `domain` pattern, the `anchor` pattern, the `calendars`
// pattern (with the refusal of a repeated code), and the patterns and maximum lengths of `zones`
// and `hours`. No default is written here: an absent optional field is not sent and the provider
// applies its own default. `.strip()` drops every other key, including the provider's `format`.
const LASTWIN_CALENDARS =
  /^(GB-EW|GB-SCT|GB-NIR|US-OPM|JP|JP-BOJ|SG|TARGET)(,(GB-EW|GB-SCT|GB-NIR|US-OPM|JP|JP-BOJ|SG|TARGET)){0,7}$/;

const lastwinSchemas: Record<string, ZodSchema> = {
  'lastwin.company_by_domain': z
    .object({
      domain: z
        .string()
        .trim()
        .min(4)
        .max(253)
        .regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/)
        .describe(
          'Public website host of the company, ASCII only, no scheme and no path (e.g. "siemens.com")',
        ),
    })
    .strip(),
  'lastwin.joint_business_days': z
    .object({
      anchor: z
        .string()
        .regex(/^202[67]-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/)
        .describe('Start date, YYYY-MM-DD, in 2026 or 2027; the start date itself never counts'),
      days: z.number().int().min(1).max(90).describe('Business days to add or subtract, 1 to 90'),
      calendars: z
        .string()
        .max(46)
        .regex(LASTWIN_CALENDARS)
        .refine((v) => new Set(v.split(',')).size === v.split(',').length, {
          message: 'Each calendar code may appear once.',
        })
        .describe(
          'Comma-separated calendar codes: GB-EW, GB-SCT, GB-NIR, US-OPM, JP, JP-BOJ, SG, TARGET (e.g. "GB-EW,US-OPM"); a date is skipped when any selected calendar is closed',
        ),
      direction: z
        .enum(['after', 'before'])
        .optional()
        .describe(
          'Count forward (after) or backward (before); when omitted the provider uses after',
        ),
    })
    .strip(),
  'lastwinoverlap.work_hours_overlap': z
    .object({
      zones: z
        .string()
        .max(200)
        .regex(/^[A-Za-z0-9_+/-]+(,[A-Za-z0-9_+/-]+){1,5}$/)
        .describe(
          'Two to six IANA time zone names, comma-separated (e.g. "Europe/Berlin,America/New_York")',
        ),
      hours: z
        .string()
        .max(120)
        .regex(/^\d{4}-\d{4}@[1-7]{1,7}(,\d{4}-\d{4}@[1-7]{1,7}){0,5}$/)
        .optional()
        .describe(
          'Work hours as HHMM-HHMM@weekdays with Monday = 1, one rule for all zones or one per zone in zone order (e.g. "0900-1700@12345"); when omitted the provider uses 0900-1700@12345',
        ),
      start: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe(
          'First UTC date, YYYY-MM-DD, from 2024-01-01 to two years ahead; when omitted the provider uses the next UTC day',
        ),
      days: z
        .number()
        .int()
        .min(1)
        .max(14)
        .optional()
        .describe('Full UTC days to search; when omitted the provider uses 7'),
      minutes: z
        .number()
        .int()
        .min(15)
        .max(240)
        .multipleOf(15)
        .optional()
        .describe('Meeting length in minutes; when omitted the provider uses 30'),
    })
    .strip(),
};

// T-1071: ClawFetch.ai (upstream-paid, POST JSON body). `.strip()` drops the provider's optional
// `headers` / `type` body fields, so they are never forwarded. The extract host rule is APIbase's
// own (ONBOARD-1207 ruling-3): exact hostnames, no substring or suffix match.
const CLAWFETCH_EXTRACT_HOSTS = new Set([
  'github.com',
  'www.npmjs.com',
  'pypi.org',
  'news.ycombinator.com',
  'www.sec.gov',
]);
const CLAWFETCH_WIKIPEDIA_HOST = /^[a-z][a-z-]{1,15}\.wikipedia\.org$/;
export const CLAWFETCH_EXTRACT_REFUSAL =
  'Only pages of GitHub, npm, PyPI, Hacker News, Wikipedia and SEC EDGAR are accepted (github.com, www.npmjs.com, pypi.org, news.ycombinator.com, <language>.wikipedia.org, www.sec.gov).';

// T-1071 R1: the raw string (not the parsed URL) is forwarded to the provider, so the host check
// must hold under any URL parser. A backslash, whitespace or control character (which WHATWG
// rewrites or drops, but an RFC 3986 parser may read as userinfo) refuses the URL outright, and
// the raw authority (text between "https://" and the first "/", "?" or "#") must be exactly the
// accepted host name: no userinfo (even empty), no port (even the default 443).
const CLAWFETCH_UNSAFE_CHARS = /[\\\s\u0000-\u001f\u007f]/;

export function isClawfetchExtractUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (CLAWFETCH_UNSAFE_CHARS.test(value)) return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (!CLAWFETCH_EXTRACT_HOSTS.has(host) && !CLAWFETCH_WIKIPEDIA_HOST.test(host)) return false;
  if (value.slice(0, 8).toLowerCase() !== 'https://') return false;
  const rest = value.slice(8);
  const end = rest.search(/[/?#]/);
  const rawAuthority = (end === -1 ? rest : rest.slice(0, end)).toLowerCase();
  return rawAuthority === host;
}

const clawfetchSchemas: Record<string, ZodSchema> = {
  'clawfetch.fetch_page': z
    .object({
      url: z
        .string()
        .url()
        .max(2048)
        .regex(/^https?:\/\//)
        .describe('Public http(s) URL of the web page to read (e.g. "https://example.com/")'),
    })
    .strip(),
  'clawfetch.extract_page': z
    .object({
      // The refine runs before `.url()`: zod 4's url check drops tab/newline from the value, and
      // the host rule must see the raw string the caller sent.
      url: z
        .string()
        .max(2048)
        .refine(isClawfetchExtractUrl, { message: CLAWFETCH_EXTRACT_REFUSAL })
        .url()
        .describe(
          'https URL of one page on github.com, www.npmjs.com, pypi.org, news.ycombinator.com, <language>.wikipedia.org or www.sec.gov (e.g. "https://www.npmjs.com/package/zod")',
        ),
    })
    .strip(),
};

// T-1072: Dutch Open Data API (upstream-paid, GET; the adapter forwards each field as a query
// parameter). The provider's batch path takes up to 20 addresses joined by "|"; APIbase sends
// exactly one, so a value containing the separator is refused here, before the 402. The provider
// states no max length for station/location; 100 is APIbase's own bound.
export const DUTCHOPENDATA_ONE_ADDRESS = 'One address per call.';

const dutchOpenDataSchemas: Record<string, ZodSchema> = {
  'dutchopendata.address_check': z
    .object({
      q: z
        .string()
        .min(3)
        .max(200)
        .refine((v) => !v.includes('|'), { message: DUTCHOPENDATA_ONE_ADDRESS })
        .describe(
          'One Dutch address: postcode and house number, or street, number and city (e.g. "1012JS 1" or "Coolsingel 40 Rotterdam")',
        ),
    })
    .strip(),
  'dutchopendata.knmi_observations': z
    .object({
      station: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .describe(
          'KNMI station: id (e.g. "0-20000-0-06260"), WMO number (e.g. "06260") or name (e.g. "De Bilt")',
        ),
    })
    .strip(),
  'dutchopendata.water_level': z
    .object({
      location: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .describe(
          'Rijkswaterstaat gauge code (e.g. "hoekvanholland") or location name (e.g. "Vlissingen", "Lobith")',
        ),
    })
    .strip(),
};

export const toolSchemas: Record<string, ZodSchema> = {
  ...weatherSchemas,
  ...cryptoSchemas,
  ...polymarketSchemas,
  ...aviasalesSchemas,
  ...sabreSchemas,
  ...amadeusSchemas,
  ...hyperliquidSchemas,
  ...asterdexSchemas,
  ...foursquareSchemas,
  ...ticketmasterSchemas,
  ...tmdbSchemas,
  ...healthSchemas,
  ...financeSchemas,
  ...musicSchemas,
  ...jobsSchemas,
  ...educationSchemas,
  ...geoSchemas,
  ...aipushSchemas,
  ...diffbotSchemas,
  ...whoisxmlSchemas,
  ...spoonacularSchemas,
  ...nasaSchemas,
  ...smithsonianSchemas,
  ...jplSchemas,
  ...malaysiagovSchemas,
  ...censusmapperSchemas,
  ...epaaqsSchemas,
  ...soilSchemas,
  ...rawgSchemas,
  ...igdbSchemas,
  ...qrserverSchemas,
  ...upcitemdbSchemas,
  ...ipapiSchemas,
  ...usgsEarthquakeSchemas,
  ...jikanSchemas,
  ...openlibrarySchemas,
  ...zerobounceSchemas,
  ...walkscoreSchemas,
  ...usrealestateSchemas,
  ...serperSchemas,
  ...tavilySchemas,
  ...perplexitySchemas,
  ...exaSchemas,
  ...newsdataSchemas,
  ...finnhubSchemas,
  ...ocrspaceSchemas,
  ...regulationsSchemas,
  ...mastodonSchemas,
  ...stabilitySchemas,
  ...twilioSchemas,
  ...telnyxSchemas,
  ...swpcSchemas,
  ...bibleSchemas,
  ...gutendexSchemas,
  ...librivoxSchemas,
  ...tatoebaSchemas,
  ...locSchemas,
  ...ukpoliceSchemas,
  ...brasilapiSchemas,
  ...ibgeSchemas,
  ...bcbSchemas,
  ...eurostatSchemas,
  ...statisticsDenmarkSchemas,
  ...datagovsgSchemas,
  ...airnowSchemas,
  ...npsSchemas,
  ...eiaSchemas,
  ...fecSchemas,
  ...langblySchemas,
  ...apisportsSchemas,
  ...apiflashSchemas,
  ...timeapiSchemas,
  ...gdeltSchemas,
  ...nwsSchemas,
  ...exchangerateSchemas,
  ...shortioSchemas,
  ...calendarificSchemas,
  ...nagerdateSchemas,
  ...sslcheckerSchemas,
  ...nhtsaSchemas,
  ...restcountriesSchemas,
  ...openfoodfactsSchemas,
  ...openbeautyfactsSchemas,
  ...randomuserSchemas,
  ...iqairSchemas,
  ...fatsecretSchemas,
  ...hunterSchemas,
  ...autodevSchemas,
  ...geocodioSchemas,
  ...podcastindexSchemas,
  ...api2pdfSchemas,
  ...convertapiSchemas,
  ...europeanaSchemas,
  ...articSchemas,
  ...blueskySchemas,
  ...edgarSchemas,
  ...companiesHouseSchemas,
  ...gleifSchemas,
  ...assemblyaiSchemas,
  ...vatcomplySchemas,
  ...namesiloSchemas,
  ...clinicaltrialsSchemas,
  ...absSchemas,
  ...telegramSchemas,
  ...pexelsSchemas,
  ...firmsSchemas,
  ...resendSchemas,
  ...fedregisterSchemas,
  ...courtlistenerSchemas,
  ...fdicSchemas,
  ...diseaseSchemas,
  ...whoSchemas,
  ...gdacsSchemas,
  ...rateapiSchemas,
  ...twitterapiSchemas,
  ...currentsSchemas,
  ...ibanapiSchemas,
  ...pubchemSchemas,
  ...openchargemapSchemas,
  ...ipqsSchemas,
  ...accountSchemas,
  ...platformSchemas,
  ...rcsbSchemas,
  ...nhtsaSafetySchemas,
  ...cactusSchemas,
  ...trackingSchemas,
  ...materialsProjectSchemas,
  ...auddSchemas,
  ...listennotesSchemas,
  ...threatintelSchemas,
  ...marketcheckSchemas,
  ...zyteSchemas,
  ...judge0Schemas,
  ...weatherapiSchemas,
  ...shipengineSchemas,
  ...postcodesIoSchemas,
  ...dhlSchemas,
  ...adzunaSchemas,
  ...zippopotamusSchemas,
  ...balldontlieSchemas,
  ...theirstackSchemas,
  ...joobleSchemas,
  ...arbeitnowSchemas,
  ...reedSchemas,
  ...remotiveSchemas,
  ...canopySchemas,
  ...spiderSchemas,
  ...imgflipSchemas,
  ...cocktaildbSchemas,
  ...githubApiSchemas,
  ...wikidataSchemas,
  ...dictionarySchemas,
  ...noaaSchemas,
  ...whoisjsonSchemas,
  ...npmSchemas,
  ...osvSchemas,
  ...censusSchemas,
  ...usaspendingSchemas,
  ...samSchemas,
  ...femaSchemas,
  ...pypiSchemas,
  ...gbifSchemas,
  ...congressSchemas,
  ...depsdevSchemas,
  ...epaSchemas,
  ...nceiSchemas,
  ...climateSchemas,
  ...quickchartSchemas,
  ...figiSchemas,
  ...usnoSchemas,
  ...wgerSchemas,
  ...emailVerifySchemas,
  ...solarSchemas,
  ...issSchemas,
  ...hfSchemas,
  ...waterSchemas,
  ...worldbankSchemas,
  ...cdcSchemas,
  ...dblpSchemas,
  ...tidesSchemas,
  ...metSchemas,
  ...rijksSchemas,
  ...cmaSchemas,
  ...razorpayifscSchemas,
  ...lichessSchemas,
  ...chesscomSchemas,
  ...awcSchemas,
  ...ukfsaSchemas,
  ...govukSchemas,
  ...scbSchemas,
  ...irctcSchemas,
  ...nvdSchemas,
  ...usajobsSchemas,
  ...nrelSchemas,
  ...opendotaSchemas,
  ...checkwxSchemas,
  ...avwxSchemas,
  ...nihreporterSchemas,
  ...fccSchemas,
  ...nasaexoplanetSchemas,
  ...unsdgSchemas,
  ...dataciteSchemas,
  ...ssbnorwaySchemas,
  ...overpassSchemas,
  ...zenodoSchemas,
  ...nasantrsSchemas,
  ...cernopendataSchemas,
  ...celestrakSchemas,
  ...eonetSchemas,
  ...rxnormSchemas,
  ...mygeneSchemas,
  ...myvariantSchemas,
  ...mychemSchemas,
  ...droughtMonitorSchemas,
  ...europepmcSchemas,
  ...rorSchemas,
  ...catalogueOfLifeSchemas,
  ...opencontextSchemas,
  ...wtoSchemas,
  ...inseeSchemas,
  ...bhlSchemas,
  ...gfwSchemas,
  ...openstatesSchemas,
  ...vamSchemas,
  ...pharmgkbSchemas,
  ...brregSchemas,
  ...wormsSchemas,
  ...bankofcanadaSchemas,
  ...opensensemapSchemas,
  ...openfdaDevicesSchemas,
  ...fdaOpenFdaSchemas,
  ...marineSchemas,
  ...mfapiSchemas,
  ...sdwisSchemas,
  ...blsMacroSchemas,
  ...mbtaTransitSchemas,
  ...unhcrSchemas,
  ...geonamesSchemas,
  ...carbonIntensityUkSchemas,
  ...opentopoDataSchemas,
  ...metNorwaySchemas,
  ...frankfurterSchemas,
  ...sunrisesunsetSchemas,
  ...pokeapiSchemas,
  ...samuniSchemas,
  ...tvmazeSchemas,
  ...hackernewsSchemas,
  ...hnalgoliaSchemas,
  ...wikipediaSchemas,
  ...irailSchemas,
  ...norgesbankSchemas,
  ...swissfsoSchemas,
  ...treasuryfiscalSchemas,
  ...usdamarsSchemas,
  ...adsbdbSchemas,
  ...faoSchemas,
  ...onsUkStatsSchemas,
  ...comtradeSchemas,
  ...lmprSchemas,
  ...treasuryDirectSchemas,
  ...opentopographySchemas,
  ...oecdStatsSchemas,
  ...bisStatsSchemas,
  ...statcanSchemas,
  ...fbiSchemas,
  ...swissnbmSchemas,
  ...eurostat2Schemas,
  ...abrSchemas,
  ...banxicoSchemas,
  ...beaSchemas,
  ...africaSchemas,
  ...hfInferenceSchemas,
  ...unhabitatSchemas,
  ...cordisSchemas,
  ...irenaSchemas,
  ...doajSchemas,
  ...clevelandArtSchemas,
  ...uniprotSchemas,
  ...biomodelsSchemas,
  ...openmeteoaqSchemas,
  ...usgsHansVolcanoSchemas,
  ...usgsNwisSchemas,
  ...whoGhoSchemas,
  ...delphiSchemas,
  ...nlmIcd11Schemas,
  ...cmsSchemas,
  ...cpscSchemas,
  ...nrcSchemas,
  ...btsTransportSchemas,
  ...cdcChronicSchemas,
  ...openskySchemas,
  ...coopsSchemas,
  ...tflSchemas,
  ...nbiSchemas,
  ...brightskySchemas,
  ...statfinSchemas,
  ...dbnomicsSchemas,
  ...smhiSchemas,
  ...dplaSchemas,
  ...aviationweatherSchemas,
  ...obisSchemas,
  ...echoSchemas,
  ...nasaCmrSchemas,
  ...chemblSchemas,
  ...medlineplusSchemas,
  ...orphadataSchemas,
  ...cbsNetherlandsSchemas,
  ...adbkidbSchemas,
  ...opentdbSchemas,
  ...jolpicaF1Schemas,
  ...thesportsdbSchemas,
  ...eurLexSchemas,
  ...euParliamentSchemas,
  ...uklegislationSchemas,
  ...ofacSchemas,
  ...postcodeJapanSchemas,
  ...p2pquakeSchemas,
  ...jmaBosaiSchemas,
  ...destatisSchemas,
  ...ecbRatesSchemas,
  ...ineSchemas,
  ...ineChileSchemas,
  ...crossrefSchemas,
  ...unpaywallSchemas,
  ...wikimediaCommonsSchemas,
  ...standardEbooksSchemas,
  ...indecGeorefSchemas,
  ...indecArgentinaSchemas,
  ...noaaFisheriesStatsSchemas,
  ...witsTradeSchemas,
  ...enviroatlasSchemas,
  ...federalRegisterSchemas,
  ...ensemblSchemas,
  ...cveMitreSchemas,
  ...usgsMrdsSchemas,
  ...paleoclimateSchemas,
  ...plosSearchSchemas,
  ...nsfAwardsSchemas,
  ...usgsNationalMapSchemas,
  ...secEdgarSchemas,
  ...usgsEpqsSchemas,
  ...cfpbComplaintsSchemas,
  ...emscSchemas,
  ...currentuvindexSchemas,
  ...gusPolandSchemas,
  ...inaturalistSchemas,
  ...figshareSchemas,
  ...openaireSchemas,
  ...gebcoSchemas,
  ...ebiMetagenomicsSchemas,
  ...imfSchemas,
  ...ecdcSurveillanceSchemas,
  ...transportRestSchemas,
  ...meteostatSchemas,
  ...copernicusSentinelSchemas,
  ...oecdDataSchemas,
  ...worldBankCckpSchemas,
  ...geoboundariesSchemas,
  ...wikimediaAnalyticsSchemas,
  ...bankOfEnglandSchemas,
  ...crossrefDataCitationsSchemas,
  ...wikimediaRestSchemas,
  ...freetogameSchemas,
  ...duckduckgoSchemas,
  ...hdxSchemas,
  ...globalHealthCovidSchemas,
  ...malariaAtlasSchemas,
  ...openCanadaSchemas,
  ...dataEuropaSchemas,
  ...macrostratSchemas,
  ...geodivaSchemas,
  ...launchLibrary2Schemas,
  ...socrataSchemas,
  ...ncbiEutilsSchemas,
  ...hdxHapiSchemas,
  ...geonetNzSchemas,
  ...bgsOgcApiSchemas,
  ...ilostatSchemas,
  ...auDataGovSchemas,
  ...ukhsaDashboardSchemas,
  ...eaHydrologySchemas,
  ...statbelSchemas,
  ...istatSchemas,
  ...mscGeometSchemas,
  ...inePortugalSchemas,
  ...bundesbankTimeseriesSchemas,
  ...ineSpainSchemas,
  ...czsoSchemas,
  ...statistikAustriaSchemas,
  ...hungaryKshSchemas,
  ...slovakiaStatisticsSchemas,
  ...latviaStatisticsSchemas,
  ...icelandStatisticsSchemas,
  ...estoniaStatisticsSchemas,
  ...estatJapanDashboardSchemas,
  ...wmoWeatherSchemas,
  ...unescoDataSchemas,
  ...deviceSchemas,
  ...openalexSchemas,
  ...semanticscholarSchemas,
  ...sepaScotlandSchemas,
  ...denmarkEnergidataserviceSchemas,
  ...ukLandregistryPricepaidSchemas,
  ...hathitrustDigitalSchemas,
  ...netherlandsPdokKadasterSchemas,
  ...norwayKartverketStedsnavnSchemas,
  ...ukEaFloodMonitoringSchemas,
  ...dogceoSchemas,
  ...nominatimOsmSchemas,
  ...archiveorgSchemas,
  ...openbrewerySchemas,
  ...dataUsaSchemas,
  ...fbiwantedSchemas,
  ...itistaxonomySchemas,
  ...orcidSchemas,
  ...apibaseSchemas,
  ...inferrailSchemas,
  ...agentExchangeSchemas,
  ...clawfetchSchemas,
  ...dutchOpenDataSchemas,
  ...edgeReportSchemas,
  ...spaceCommandSchemas,
  ...pnlSchemas,
  ...richtegSchemas,
  ...lastwinSchemas,
};
