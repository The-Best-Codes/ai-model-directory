import type { ProviderDefinition } from "./types.ts";
import { ai302Provider } from "./302ai.ts";
import { abacusProvider } from "./abacus.ts";
import { abliteratedllmProvider } from "./abliteratedllm.ts";
import { aboveProvider } from "./above.ts";
import { adzukiProvider } from "./adzuki.ts";
import { agnesProvider } from "./agnes.ts";
import { aiRouterProvider } from "./ai-router.ts";
import { aiandProvider } from "./aiand.ts";
import { aigatewayProvider } from "./aigateway.ts";
import { aigrowProvider } from "./aigrow.ts";
import { aihubmixProvider } from "./aihubmix.ts";
import { aimlapiProvider } from "./aimlapi.ts";
import { aionProvider } from "./aion.ts";
import { aipgProvider } from "./aipg.ts";
import { akiIoProvider } from "./aki-io.ts";
import { alibabaCnProvider } from "./alibaba-cn.ts";
import { alibabaCodingPlanProvider } from "./alibaba-coding-plan.ts";
import { alibabaCodingPlanCnProvider } from "./alibaba-coding-plan-cn.ts";
import { ambientProvider } from "./ambient.ts";
import { anonrouterProvider } from "./anonrouter.ts";
import { antLingProvider } from "./ant-ling.ts";
import { anthropicProvider } from "./anthropic.ts";
import { antirefusalProvider } from "./antirefusal.ts";
import { anyapiProvider } from "./anyapi.ts";
import { apiAirforceProvider } from "./api-airforce.ts";
import { apikoProvider } from "./apiko.ts";
import { atlaraProvider } from "./atlara.ts";
import { aurikoProvider } from "./auriko.ts";
import { avianProvider } from "./avian.ts";
import { basetenProvider } from "./baseten.ts";
import { bazaarlinkProvider } from "./bazaarlink.ts";
import { beeProvider } from "./bee.ts";
import { bergetProvider } from "./berget.ts";
import { bigmodelProvider } from "./bigmodel.ts";
import { boundlessProvider } from "./boundless.ts";
import { builditomiProvider } from "./builditomi.ts";
import { bumoProvider } from "./bumo.ts";
import { cdkapiProvider } from "./cdkapi.ts";
import { cerebrasProvider } from "./cerebras.ts";
import { cheapaimodelProvider } from "./cheapaimodel.ts";
import { cheapestTokenProvider } from "./cheapest-token.ts";
import { cheapllmProvider } from "./cheapllm.ts";
import { chutesProvider } from "./chutes.ts";
import { clineProvider } from "./cline.ts";
import { cloudcodeProvider } from "./cloudcode.ts";
import { cloudferroSherlockProvider } from "./cloudferro-sherlock.ts";
import { cloudflareWorkersAiProvider } from "./cloudflare-workers-ai.ts";
import { cohereProvider } from "./cohere.ts";
import { commandcodeProvider } from "./commandcode.ts";
import { concentrateProvider } from "./concentrate.ts";
import { confidentialAiProvider } from "./confidential-ai.ts";
import { coralbricksProvider } from "./coralbricks.ts";
import { cortecsProvider } from "./cortecs.ts";
import { crossmodelProvider } from "./crossmodel.ts";
import { daoxeProvider } from "./daoxe.ts";
import { deepinfraProvider } from "./deepinfra.ts";
import { deepseekProvider } from "./deepseek.ts";
import { deftrouterProvider } from "./deftrouter.ts";
import { digitaloceanProvider } from "./digitalocean.ts";
import { dinferenceProvider } from "./dinference.ts";
import { dothooshProvider } from "./dothoosh.ts";
import { doublewordProvider } from "./doubleword.ts";
import { droprouterProvider } from "./droprouter.ts";
import { echoProvider } from "./echo.ts";
import { edenaiProvider } from "./edenai.ts";
import { electronhubProvider } from "./electronhub.ts";
import { empiriolabsProvider } from "./empiriolabs.ts";
import { engyProvider } from "./engy.ts";
import { entrimProvider } from "./entrim.ts";
import { evensailProvider } from "./evensail.ts";
import { ezkielynaProvider } from "./ezkielyna.ts";
import { fastinoProvider } from "./fastino.ts";
import { fastrouterProvider } from "./fastrouter.ts";
import { fireworksAiProvider } from "./fireworks-ai.ts";
import { flatkeyProvider } from "./flatkey.ts";
import { fortytwoProvider } from "./fortytwo.ts";
import { freemodelProvider } from "./freemodel.ts";
import { friendliProvider } from "./friendli.ts";
import { gisooProvider } from "./gisoo.ts";
import { githubCopilotProvider } from "./github-copilot.ts";
import { gmicloudProvider } from "./gmicloud.ts";
import { googleProvider } from "./google.ts";
import { greenptProvider } from "./greenpt.ts";
import { groqProvider } from "./groq.ts";
import { heliconeProvider } from "./helicone.ts";
import { hostingerRouterProvider } from "./hostinger-router.ts";
import { hpcAiProvider } from "./hpc-ai.ts";
import { hubrisProvider } from "./hubris.ts";
import { huggingfaceProvider } from "./huggingface.ts";
import { humainProvider } from "./humain.ts";
import { hyperProvider } from "./hyper.ts";
import { icodeeasyProvider } from "./icodeeasy.ts";
import { impossiblProvider } from "./impossibl.ts";
import { inceptronProvider } from "./inceptron.ts";
import { incoProvider } from "./inco.ts";
import { inferProvider } from "./infer.ts";
import { inferallProvider } from "./inferall.ts";
import { inferenceProvider } from "./inference.ts";
import { inferenceapisProvider } from "./inferenceapis.ts";
import { inferrisProvider } from "./inferris.ts";
import { infersiaProvider } from "./infersia.ts";
import { infomaniakProvider } from "./infomaniak.ts";
import { ioNetProvider } from "./io-net.ts";
import { isoquantProvider } from "./isoquant.ts";
import { iteracomputeProvider } from "./iteracompute.ts";
import { jalapenoProvider } from "./jalapeno.ts";
import { jiekouProvider } from "./jiekou.ts";
import { joingonkaProvider } from "./joingonka.ts";
import { kelnProvider } from "./keln.ts";
import { kenariProvider } from "./kenari.ts";
import { kiloProvider } from "./kilo.ts";
import { kimchiProvider } from "./kimchi.ts";
import { kiosapiProvider } from "./kiosapi.ts";
import { kitaniProvider } from "./kitani.ts";
import { klavoProvider } from "./klavo.ts";
import { kosmikProvider } from "./kosmik.ts";
import { kunavoProvider } from "./kunavo.ts";
import { liquidProvider } from "./liquid.ts";
import { literouterProvider } from "./literouter.ts";
import { llmgatewayProvider } from "./llmgateway.ts";
import { llmtrProvider } from "./llmtr.ts";
import { logitsProvider } from "./logits.ts";
import { longcatProvider } from "./longcat.ts";
import { lowrouterProvider } from "./lowrouter.ts";
import { lucidqueryProvider } from "./lucidquery.ts";
import { mallardProvider } from "./mallard.ts";
import { martllmProvider } from "./martllm.ts";
import { meganovaProvider } from "./meganova.ts";
import { meliousProvider } from "./melious.ts";
import { meragptProvider } from "./meragpt.ts";
import { metaProvider } from "./meta.ts";
import { mistralProvider } from "./mistral.ts";
import { mixlayerProvider } from "./mixlayer.ts";
import { mnnProvider } from "./mnn.ts";
import { moarkProvider } from "./moark.ts";
import { modalProvider } from "./modal.ts";
import { modelisProvider } from "./modelis.ts";
import { modelscopeProvider } from "./modelscope.ts";
import { moneoProvider } from "./moneo.ts";
import { morseProvider } from "./morse.ts";
import { munitoProvider } from "./munito.ts";
import { munitoEuProvider } from "./munito-eu.ts";
import { nagaProvider } from "./naga.ts";
import { nanoGptProvider } from "./nano-gpt.ts";
import { nararouterProvider } from "./nararouter.ts";
import { nearaiProvider } from "./nearai.ts";
import { nebiusProvider } from "./nebius.ts";
import { neonProvider } from "./neon.ts";
import { neuralwattProvider } from "./neuralwatt.ts";
import { nodecodeProvider } from "./nodecode.ts";
import { nokeepProvider } from "./nokeep.ts";
import { notholyProvider } from "./notholy.ts";
import { nousPortalProvider } from "./nous-portal.ts";
import { novitaProvider } from "./novita.ts";
import { nvidiaProvider } from "./nvidia.ts";
import { oathbreakerProvider } from "./oathbreaker.ts";
import { obscurifyAiProvider } from "./obscurify-ai.ts";
import { ofoxProvider } from "./ofox.ts";
import { ollamaCloudProvider } from "./ollama-cloud.ts";
import { openaiProvider } from "./openai.ts";
import { opencodeZenProvider } from "./opencode-zen.ts";
import { openrouterProvider } from "./openrouter.ts";
import { opperProvider } from "./opper.ts";
import { orcarouterProvider } from "./orcarouter.ts";
import { ovhcloudProvider } from "./ovhcloud.ts";
import { perplexityProvider } from "./perplexity.ts";
import { phalaProvider } from "./phala.ts";
import { phaseProvider } from "./phase.ts";
import { poeProvider } from "./poe.ts";
import { powerspringProvider } from "./powerspring.ts";
import { primeProvider } from "./prime.ts";
import { proxystacksProvider } from "./proxystacks.ts";
import { qiniuProvider } from "./qiniu.ts";
import { quiverProvider } from "./quiver.ts";
import { raylineProvider } from "./rayline.ts";
import { regoloAiProvider } from "./regolo-ai.ts";
import { requestyProvider } from "./requesty.ts";
import { routingRunProvider } from "./routing-run.ts";
import { ruapiProvider } from "./ruapi.ts";
import { runcrateProvider } from "./runcrate.ts";
import { saggProvider } from "./sagg.ts";
import { sakanaProvider } from "./sakana.ts";
import { saladCloudProvider } from "./salad-cloud.ts";
import { sambanovaProvider } from "./sambanova.ts";
import { sandbaseProvider } from "./sandbase.ts";
import { sapAiCoreProvider } from "./sap-ai-core.ts";
import { sarvamProvider } from "./sarvam.ts";
import { saygmProvider } from "./saygm.ts";
import { scalewayProvider } from "./scaleway.ts";
import { scxAiProvider } from "./scx-ai.ts";
import { seaLionProvider } from "./sea-lion.ts";
import { sensenovaTokenPlanProvider } from "./sensenova-token-plan.ts";
import { sidehopProvider } from "./sidehop.ts";
import { sokkanProvider } from "./sokkan.ts";
import { sparrowcodesProvider } from "./sparrowcodes.ts";
import { spekaProvider } from "./speka.ts";
import { standardcomputeProvider } from "./standardcompute.ts";
import { steadyrouterProvider } from "./steadyrouter.ts";
import { subqProvider } from "./subq.ts";
import { synapProvider } from "./synap.ts";
import { syntheticProvider } from "./synthetic.ts";
import { synthoraiProvider } from "./synthorai.ts";
import { tapixProvider } from "./tapix.ts";
import { teamorouterProvider } from "./teamorouter.ts";
import { teapotRouterProvider } from "./teapot-router.ts";
import { tetrateProvider } from "./tetrate.ts";
import { theGridAiProvider } from "./the-grid-ai.ts";
import { tinfoilProvider } from "./tinfoil.ts";
import { toapisProvider } from "./toapis.ts";
import { togetheraiProvider } from "./togetherai.ts";
import { tokengoProvider } from "./tokengo.ts";
import { tokenharborProvider } from "./tokenharbor.ts";
import { tokenifyProvider } from "./tokenify.ts";
import { tokenlabProvider } from "./tokenlab.ts";
import { tokenrouterProvider } from "./tokenrouter.ts";
import { tokenwattProvider } from "./tokenwatt.ts";
import { trustedrouterProvider } from "./trustedrouter.ts";
import { trustedtokensProvider } from "./trustedtokens.ts";
import { typhoonProvider } from "./typhoon.ts";
import { umansAiProvider } from "./umans-ai.ts";
import { uncensuredaiProvider } from "./uncensuredai.ts";
import { unorouterProvider } from "./unorouter.ts";
import { unrestrictedProvider } from "./unrestricted.ts";
import { uplinkswitchProvider } from "./uplinkswitch.ts";
import { vancineProvider } from "./vancine.ts";
import { veniceProvider } from "./venice.ts";
import { vercelProvider } from "./vercel.ts";
import { visparkProvider } from "./vispark.ts";
import { vivgridProvider } from "./vivgrid.ts";
import { voidAiProvider } from "./void-ai.ts";
import { vultrProvider } from "./vultr.ts";
import { waferAiProvider } from "./wafer-ai.ts";
import { wallabyProvider } from "./wallaby.ts";
import { wallyProvider } from "./wally.ts";
import { wandbProvider } from "./wandb.ts";
import { watsonxProvider } from "./watsonx.ts";
import { xaiProvider } from "./xai.ts";
import { xiaomiProvider } from "./xiaomi.ts";
import { xpersonaProvider } from "./xpersona.ts";
import { xxapiProvider } from "./xxapi.ts";
import { zaiProvider } from "./zai.ts";
import { zenifraProvider } from "./zenifra.ts";
import { zenmuxProvider } from "./zenmux.ts";
import { zerogpuProvider } from "./zerogpu.ts";
import { zyloProvider } from "./zylo.ts";

export const providers: ProviderDefinition[] = [
  ai302Provider,
  abacusProvider,
  abliteratedllmProvider,
  aboveProvider,
  adzukiProvider,
  agnesProvider,
  aiRouterProvider,
  aiandProvider,
  aigatewayProvider,
  aigrowProvider,
  aihubmixProvider,
  aimlapiProvider,
  aionProvider,
  aipgProvider,
  akiIoProvider,
  alibabaCnProvider,
  alibabaCodingPlanProvider,
  alibabaCodingPlanCnProvider,
  ambientProvider,
  anonrouterProvider,
  antLingProvider,
  anthropicProvider,
  antirefusalProvider,
  anyapiProvider,
  apiAirforceProvider,
  apikoProvider,
  atlaraProvider,
  aurikoProvider,
  avianProvider,
  basetenProvider,
  bazaarlinkProvider,
  beeProvider,
  bergetProvider,
  bigmodelProvider,
  boundlessProvider,
  builditomiProvider,
  bumoProvider,
  cdkapiProvider,
  cerebrasProvider,
  cheapaimodelProvider,
  cheapestTokenProvider,
  cheapllmProvider,
  chutesProvider,
  clineProvider,
  cloudcodeProvider,
  cloudferroSherlockProvider,
  cloudflareWorkersAiProvider,
  cohereProvider,
  commandcodeProvider,
  concentrateProvider,
  confidentialAiProvider,
  coralbricksProvider,
  cortecsProvider,
  crossmodelProvider,
  daoxeProvider,
  deepinfraProvider,
  deepseekProvider,
  deftrouterProvider,
  digitaloceanProvider,
  dinferenceProvider,
  dothooshProvider,
  doublewordProvider,
  droprouterProvider,
  echoProvider,
  edenaiProvider,
  electronhubProvider,
  empiriolabsProvider,
  engyProvider,
  entrimProvider,
  evensailProvider,
  ezkielynaProvider,
  fastinoProvider,
  fastrouterProvider,
  fireworksAiProvider,
  flatkeyProvider,
  fortytwoProvider,
  freemodelProvider,
  friendliProvider,
  gisooProvider,
  githubCopilotProvider,
  gmicloudProvider,
  googleProvider,
  greenptProvider,
  groqProvider,
  heliconeProvider,
  hostingerRouterProvider,
  hpcAiProvider,
  hubrisProvider,
  huggingfaceProvider,
  humainProvider,
  hyperProvider,
  icodeeasyProvider,
  impossiblProvider,
  inceptronProvider,
  incoProvider,
  inferProvider,
  inferallProvider,
  inferenceProvider,
  inferenceapisProvider,
  inferrisProvider,
  infersiaProvider,
  infomaniakProvider,
  ioNetProvider,
  isoquantProvider,
  iteracomputeProvider,
  jalapenoProvider,
  jiekouProvider,
  joingonkaProvider,
  kelnProvider,
  kenariProvider,
  kiloProvider,
  kimchiProvider,
  kiosapiProvider,
  kitaniProvider,
  klavoProvider,
  kosmikProvider,
  kunavoProvider,
  liquidProvider,
  literouterProvider,
  llmgatewayProvider,
  llmtrProvider,
  logitsProvider,
  longcatProvider,
  lowrouterProvider,
  lucidqueryProvider,
  mallardProvider,
  martllmProvider,
  meganovaProvider,
  meliousProvider,
  meragptProvider,
  metaProvider,
  mistralProvider,
  mixlayerProvider,
  mnnProvider,
  moarkProvider,
  modalProvider,
  modelisProvider,
  modelscopeProvider,
  moneoProvider,
  morseProvider,
  munitoProvider,
  munitoEuProvider,
  nagaProvider,
  nanoGptProvider,
  nararouterProvider,
  nearaiProvider,
  nebiusProvider,
  neonProvider,
  neuralwattProvider,
  nodecodeProvider,
  nokeepProvider,
  notholyProvider,
  nousPortalProvider,
  novitaProvider,
  nvidiaProvider,
  oathbreakerProvider,
  obscurifyAiProvider,
  ofoxProvider,
  ollamaCloudProvider,
  openaiProvider,
  opencodeZenProvider,
  openrouterProvider,
  opperProvider,
  orcarouterProvider,
  ovhcloudProvider,
  perplexityProvider,
  phalaProvider,
  phaseProvider,
  poeProvider,
  powerspringProvider,
  primeProvider,
  proxystacksProvider,
  qiniuProvider,
  quiverProvider,
  raylineProvider,
  regoloAiProvider,
  requestyProvider,
  routingRunProvider,
  ruapiProvider,
  runcrateProvider,
  saggProvider,
  sakanaProvider,
  saladCloudProvider,
  sambanovaProvider,
  sandbaseProvider,
  sapAiCoreProvider,
  sarvamProvider,
  saygmProvider,
  scalewayProvider,
  scxAiProvider,
  seaLionProvider,
  sensenovaTokenPlanProvider,
  sidehopProvider,
  sokkanProvider,
  sparrowcodesProvider,
  spekaProvider,
  standardcomputeProvider,
  steadyrouterProvider,
  subqProvider,
  synapProvider,
  syntheticProvider,
  synthoraiProvider,
  tapixProvider,
  teamorouterProvider,
  teapotRouterProvider,
  tetrateProvider,
  theGridAiProvider,
  tinfoilProvider,
  toapisProvider,
  togetheraiProvider,
  tokengoProvider,
  tokenharborProvider,
  tokenifyProvider,
  tokenlabProvider,
  tokenrouterProvider,
  tokenwattProvider,
  trustedrouterProvider,
  trustedtokensProvider,
  typhoonProvider,
  umansAiProvider,
  uncensuredaiProvider,
  unorouterProvider,
  unrestrictedProvider,
  uplinkswitchProvider,
  vancineProvider,
  veniceProvider,
  vercelProvider,
  visparkProvider,
  vivgridProvider,
  voidAiProvider,
  vultrProvider,
  waferAiProvider,
  wallabyProvider,
  wallyProvider,
  wandbProvider,
  watsonxProvider,
  xaiProvider,
  xiaomiProvider,
  xpersonaProvider,
  xxapiProvider,
  zaiProvider,
  zenifraProvider,
  zenmuxProvider,
  zerogpuProvider,
  zyloProvider,
];
