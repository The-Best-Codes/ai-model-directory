import type { ProviderDefinition } from "./types.ts";
import { ai302Provider } from "./302ai.ts";
import { abacusProvider } from "./abacus.ts";
import { abliteratedllmProvider } from "./abliteratedllm.ts";
import { aboveProvider } from "./above.ts";
import { agentrouterProvider } from "./agentrouter.ts";
import { agnesProvider } from "./agnes.ts";
import { aiandProvider } from "./aiand.ts";
import { aigatewayProvider } from "./aigateway.ts";
import { aigrowProvider } from "./aigrow.ts";
import { aihubmixProvider } from "./aihubmix.ts";
import { aimlapiProvider } from "./aimlapi.ts";
import { aionProvider } from "./aion.ts";
import { aipgProvider } from "./aipg.ts";
import { alibabaCnProvider } from "./alibaba-cn.ts";
import { ambientProvider } from "./ambient.ts";
import { antLingProvider } from "./ant-ling.ts";
import { anthropicProvider } from "./anthropic.ts";
import { anyapiProvider } from "./anyapi.ts";
import { apiAirforceProvider } from "./api-airforce.ts";
import { avianProvider } from "./avian.ts";
import { basetenProvider } from "./baseten.ts";
import { bazaarlinkProvider } from "./bazaarlink.ts";
import { bergetProvider } from "./berget.ts";
import { bigmodelProvider } from "./bigmodel.ts";
import { bothubProvider } from "./bothub.ts";
import { bumoProvider } from "./bumo.ts";
import { cerebrasProvider } from "./cerebras.ts";
import { chutesProvider } from "./chutes.ts";
import { clineProvider } from "./cline.ts";
import { cloudflareWorkersAiProvider } from "./cloudflare-workers-ai.ts";
import { cohereProvider } from "./cohere.ts";
import { commandcodeProvider } from "./commandcode.ts";
import { concentrateProvider } from "./concentrate.ts";
import { coralbricksProvider } from "./coralbricks.ts";
import { cortecsProvider } from "./cortecs.ts";
import { crossmodelProvider } from "./crossmodel.ts";
import { daoxeProvider } from "./daoxe.ts";
import { deepinfraProvider } from "./deepinfra.ts";
import { deepseekProvider } from "./deepseek.ts";
import { dothooshProvider } from "./dothoosh.ts";
import { edenaiProvider } from "./edenai.ts";
import { electronhubProvider } from "./electronhub.ts";
import { empiriolabsProvider } from "./empiriolabs.ts";
import { engyProvider } from "./engy.ts";
import { entrimProvider } from "./entrim.ts";
import { fastinoProvider } from "./fastino.ts";
import { fastrouterProvider } from "./fastrouter.ts";
import { fireworksAiProvider } from "./fireworks-ai.ts";
import { friendliProvider } from "./friendli.ts";
import { gisooProvider } from "./gisoo.ts";
import { githubCopilotProvider } from "./github-copilot.ts";
import { googleProvider } from "./google.ts";
import { groqProvider } from "./groq.ts";
import { heliconeProvider } from "./helicone.ts";
import { hostingerRouterProvider } from "./hostinger-router.ts";
import { hubrisProvider } from "./hubris.ts";
import { huggingfaceProvider } from "./huggingface.ts";
import { hyperProvider } from "./hyper.ts";
import { impossiblProvider } from "./impossibl.ts";
import { inceptionProvider } from "./inception.ts";
import { inceptronProvider } from "./inceptron.ts";
import { incoProvider } from "./inco.ts";
import { inferallProvider } from "./inferall.ts";
import { inferenceProvider } from "./inference.ts";
import { inferenceapisProvider } from "./inferenceapis.ts";
import { infersiaProvider } from "./infersia.ts";
import { ioNetProvider } from "./io-net.ts";
import { isoquantProvider } from "./isoquant.ts";
import { iteracomputeProvider } from "./iteracompute.ts";
import { jiekouProvider } from "./jiekou.ts";
import { joingonkaProvider } from "./joingonka.ts";
import { kelnProvider } from "./keln.ts";
import { kenariProvider } from "./kenari.ts";
import { kiloProvider } from "./kilo.ts";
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
import { lowrouterProvider } from "./lowrouter.ts";
import { lucidqueryProvider } from "./lucidquery.ts";
import { mallardProvider } from "./mallard.ts";
import { meganovaProvider } from "./meganova.ts";
import { meragptProvider } from "./meragpt.ts";
import { metaProvider } from "./meta.ts";
import { mistralProvider } from "./mistral.ts";
import { mixlayerProvider } from "./mixlayer.ts";
import { mnnProvider } from "./mnn.ts";
import { moarkProvider } from "./moark.ts";
import { modelisProvider } from "./modelis.ts";
import { modelscopeProvider } from "./modelscope.ts";
import { moneoProvider } from "./moneo.ts";
import { morseProvider } from "./morse.ts";
import { nagaProvider } from "./naga.ts";
import { nanoGptProvider } from "./nano-gpt.ts";
import { nararouterProvider } from "./nararouter.ts";
import { nearaiProvider } from "./nearai.ts";
import { nebiusProvider } from "./nebius.ts";
import { neonProvider } from "./neon.ts";
import { neuralwattProvider } from "./neuralwatt.ts";
import { nodecodeProvider } from "./nodecode.ts";
import { nokeepProvider } from "./nokeep.ts";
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
import { qihangAiProvider } from "./qihang-ai.ts";
import { qiniuProvider } from "./qiniu.ts";
import { quiverProvider } from "./quiver.ts";
import { raylineProvider } from "./rayline.ts";
import { requestyProvider } from "./requesty.ts";
import { routingRunProvider } from "./routing-run.ts";
import { runcrateProvider } from "./runcrate.ts";
import { saggProvider } from "./sagg.ts";
import { sakanaProvider } from "./sakana.ts";
import { sambanovaProvider } from "./sambanova.ts";
import { sarvamProvider } from "./sarvam.ts";
import { saygmProvider } from "./saygm.ts";
import { scxAiProvider } from "./scx-ai.ts";
import { seaLionProvider } from "./sea-lion.ts";
import { sensenovaTokenPlanProvider } from "./sensenova-token-plan.ts";
import { sokkanProvider } from "./sokkan.ts";
import { sparrowcodesProvider } from "./sparrowcodes.ts";
import { spekaProvider } from "./speka.ts";
import { standardcomputeProvider } from "./standardcompute.ts";
import { syntheticProvider } from "./synthetic.ts";
import { tapixProvider } from "./tapix.ts";
import { tetrateProvider } from "./tetrate.ts";
import { theGridAiProvider } from "./the-grid-ai.ts";
import { tinfoilProvider } from "./tinfoil.ts";
import { togetheraiProvider } from "./togetherai.ts";
import { tokenifyProvider } from "./tokenify.ts";
import { tokenlabProvider } from "./tokenlab.ts";
import { tokenrouterProvider } from "./tokenrouter.ts";
import { tokenwattProvider } from "./tokenwatt.ts";
import { trustedrouterProvider } from "./trustedrouter.ts";
import { typhoonProvider } from "./typhoon.ts";
import { umansAiProvider } from "./umans-ai.ts";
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
import { wallyProvider } from "./wally.ts";
import { wandbProvider } from "./wandb.ts";
import { xaiProvider } from "./xai.ts";
import { xiaomiProvider } from "./xiaomi.ts";
import { xpersonaProvider } from "./xpersona.ts";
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
  agentrouterProvider,
  agnesProvider,
  aiandProvider,
  aigatewayProvider,
  aigrowProvider,
  aihubmixProvider,
  aimlapiProvider,
  aionProvider,
  aipgProvider,
  alibabaCnProvider,
  ambientProvider,
  antLingProvider,
  anthropicProvider,
  anyapiProvider,
  apiAirforceProvider,
  avianProvider,
  basetenProvider,
  bazaarlinkProvider,
  bergetProvider,
  bigmodelProvider,
  bothubProvider,
  bumoProvider,
  cerebrasProvider,
  chutesProvider,
  clineProvider,
  cloudflareWorkersAiProvider,
  cohereProvider,
  commandcodeProvider,
  concentrateProvider,
  coralbricksProvider,
  cortecsProvider,
  crossmodelProvider,
  daoxeProvider,
  deepinfraProvider,
  deepseekProvider,
  dothooshProvider,
  edenaiProvider,
  electronhubProvider,
  empiriolabsProvider,
  engyProvider,
  entrimProvider,
  fastinoProvider,
  fastrouterProvider,
  fireworksAiProvider,
  friendliProvider,
  gisooProvider,
  githubCopilotProvider,
  googleProvider,
  groqProvider,
  heliconeProvider,
  hostingerRouterProvider,
  hubrisProvider,
  huggingfaceProvider,
  hyperProvider,
  impossiblProvider,
  inceptionProvider,
  inceptronProvider,
  incoProvider,
  inferallProvider,
  inferenceProvider,
  inferenceapisProvider,
  infersiaProvider,
  ioNetProvider,
  isoquantProvider,
  iteracomputeProvider,
  jiekouProvider,
  joingonkaProvider,
  kelnProvider,
  kenariProvider,
  kiloProvider,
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
  lowrouterProvider,
  lucidqueryProvider,
  mallardProvider,
  meganovaProvider,
  meragptProvider,
  metaProvider,
  mistralProvider,
  mixlayerProvider,
  mnnProvider,
  moarkProvider,
  modelisProvider,
  modelscopeProvider,
  moneoProvider,
  morseProvider,
  nagaProvider,
  nanoGptProvider,
  nararouterProvider,
  nearaiProvider,
  nebiusProvider,
  neonProvider,
  neuralwattProvider,
  nodecodeProvider,
  nokeepProvider,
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
  qihangAiProvider,
  qiniuProvider,
  quiverProvider,
  raylineProvider,
  requestyProvider,
  routingRunProvider,
  runcrateProvider,
  saggProvider,
  sakanaProvider,
  sambanovaProvider,
  sarvamProvider,
  saygmProvider,
  scxAiProvider,
  seaLionProvider,
  sensenovaTokenPlanProvider,
  sokkanProvider,
  sparrowcodesProvider,
  spekaProvider,
  standardcomputeProvider,
  syntheticProvider,
  tapixProvider,
  tetrateProvider,
  theGridAiProvider,
  tinfoilProvider,
  togetheraiProvider,
  tokenifyProvider,
  tokenlabProvider,
  tokenrouterProvider,
  tokenwattProvider,
  trustedrouterProvider,
  typhoonProvider,
  umansAiProvider,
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
  wallyProvider,
  wandbProvider,
  xaiProvider,
  xiaomiProvider,
  xpersonaProvider,
  zaiProvider,
  zenifraProvider,
  zenmuxProvider,
  zerogpuProvider,
  zyloProvider,
];
