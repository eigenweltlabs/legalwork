# Models and Fusion

Open in LegalWork: [AI Providers](legalwork://app/settings/ai), [Tabular Review settings](legalwork://app/settings/tabular-review).

## Web search

Ask the assistant to search the web in a chat. Search follows the chat's web permissions and network settings. Opening a result's complete page is a separate web request and follows those settings too.

With an entitled paid LegalWork account, searches use AWS Web Search through Eigenwelt's gateway in your firm's platform hosting region. Your firm's region choices on the Model API **Models** page control the search endpoint:

| Enabled regions | Search endpoint |
| --- | --- |
| Europe only | AWS Ireland (`eu-west-1`) |
| United States only | AWS Virginia (`us-east-1`) |
| Both | The selected Eigenwelt chat model's region |
| Both, with your own provider or an unknown model region | AWS Ireland |

An account that has never chosen regions defaults to Europe. If neither supported region is enabled, paid search is unavailable until a firm admin enables Europe or the United States. The Model API checks the current choices on every search, so a stale model selection cannot override the firm's settings. A search outage does not switch to another region.

Gateway hosting and the AWS search endpoint are separate choices. Shared services and compatibility endpoints follow the processing locations in the Eigenwelt Plus privacy notice; selecting a US search endpoint alone does not guarantee US-only processing. Endpoint selection does not change the customer's saved chat history or the handling of a subsequent page read by its source website. Search costs **€0.01 per completed search** in either region, including searches without matches, and uses the account's existing AI allowance or prepaid usage. Standalone Jev API keys cannot use paid search.

Firm administrators manage **Policies > Tool Permissions > Web Search** on the Model API platform, using **Not set**, **Allow**, **Ask first** or **Never allow**. LegalWork reuses the same permission in **Settings > Tool Permissions > Web Search** for managed web searches and page reads. Firm restrictions are applied through the existing policy sync; members can keep stricter settings. **Never allow** hides these tools and blocks requests. **Ask first** requires approval before sending requests. The paid-search gateway also checks the firm’s unconditional block, so a stale client cannot bypass it. Chat models remain available. This is not a general block on browser tools, shell commands or connected apps.

Free and lapsed accounts continue to use free Exa search. No separate AWS or Exa key is needed. Paid-search failures and usage limits are reported in the chat; they do not silently send the query to Exa. Check your account connection or request more usage when prompted.

When paid search is blocked by an exhausted allowance, an empty credit balance or a spending limit, the chat shows the same usage controls as a model allowance failure, below the search activity. You can leave tool details collapsed. Members can choose **Request more usage**; firm admins see the relevant spending settings or credit options. Restore access, then ask the assistant to retry. A blocked search is not charged. If the chat uses your own model provider, the card says **Web search limit reached** and explains that search uses your Eigenwelt allowance. Your chat model provider has separate usage limits; the search limit does not indicate that its allowance is exhausted.

The search usage controls remain visible when the assistant catches or rewrites a search error in Code Mode, including after reopening the chat. They use the search tool's confirmed allowance details rather than the assistant's summary of the error.

If a search reports **The web search service is unavailable**, retry later. Changing the search terms does not resolve a service outage. A failed search does not mean that no matching information exists.

Paid searches accept up to **200 characters per query**. The assistant must reformulate longer searches instead of truncating legal citations. Results include excerpts and source links; ask the assistant to open the relevant sources when excerpts omit an important passage. Search processing does not change the app's saved chat history or the destination website's handling of a subsequent page read.

For searches within a website, use a domain-only restriction such as `site:ris.bka.gv.at`. Adding a URL path, such as `site:ris.bka.gv.at/GeltendeFassung`, can miss available sources. Keep the domain and add relevant words such as `Geltende Fassung`, then check the returned source URLs. Keywords do not guarantee that a result belongs to a particular URL path. No matches do not establish that a law or decision is absent. LegalWork sends the query as requested; it does not silently broaden it or run another billed search.

## Connect and select a model

Open **Settings > AI Providers**, choose the connection action, then follow the provider's supported sign-in or API-key flow. The provider catalog includes hosted services and OpenAI-compatible custom endpoints. For a local service such as Ollama, install and start that service, make the intended model available, and configure its endpoint/model through the local provider flow.

A connection you add, including a local model such as LM Studio, is available in all projects on this computer. Editing it or selecting **Disconnect** in **Settings > AI Providers** applies to all projects too. To stop using a provider in one project only, disable it there instead.

Connections that earlier versions saved in a single project become available in all projects the next time LegalWork starts. If several projects had the same connection with different models, all those models are listed. A project whose connection has the same ID but a different address keeps its own.

For ChatGPT, choose **Add provider > Continue with ChatGPT**, complete sign-in in your browser, and keep LegalWork open until its connection dialog closes. This also applies when an OpenAI API key or firm connection is already listed. After sign-in, open the chat's model picker to choose an available OpenAI model. The connection is available across local projects; project-specific model restrictions still apply.

Select a connected model using the chat's model picker. Search by model or provider. Disabling a provider in the picker hides its models from selection; disconnecting its credentials is a separate settings action. A model listed by a provider may still be unavailable to your account, region or quota. Use the actual provider error to diagnose this.

When no chat model has been selected yet, connecting your first provider selects its available default model automatically, including during onboarding. Onboarding continues to the remaining setup steps without opening the chat's model picker. You can change the model in the chat's model picker after setup. An existing available selection is kept. If Azure discovery replaces catalog model IDs with deployment names, the selection follows an available deployment from the same provider.

If a provider is connected but no model is selected, the Home composer shows **Select model**, which opens the model picker. **Connect a model provider** appears when no provider is connected.

For Azure, open **Settings > AI Providers > Add provider**, choose **Azure**, and enter your resource name and API key. LegalWork discovers the resource's deployments automatically; choose the deployment name in the chat's model picker. You do not need to enter model definitions yourself. A model marked deprecated in the public catalog can still appear when Azure reports a matching deployment. Deprecation does not extend Azure's retirement date or guarantee continued access.

After adding a deployment, reconnect Azure to reload its deployment list. If discovery fails, the provider can show its general catalog instead of your resource's deployments. Check the resource name, key, network access and Azure firewall rules before retrying. Switching accounts loads the new account's deployments.

### Choose a model in the message box

While LegalWork starts, you can type your message. **Send** becomes available once LegalWork has checked which models the project can use. If **Refresh models** appears in the message box, click it to retry. Your draft stays in place.

On **Home** or in a chat, click the dial beside the microphone to open **Choose difficulty**. If you have no saved choice, the slider starts at **Default** when available. Choose **Low**, **Default** or **High** to see which model will answer. You can also use the arrow keys to skip unavailable positions.

When you first use the dial, LegalWork checks your saved choice for the chat or Assistant. If the dial would select that exact model in the same region, it opens at that difficulty. Otherwise, an available saved model keeps its name and thinking level. If your model is unavailable, the dial uses an available position.

Click the info icon to the left of the model name to see how LegalWork chooses a model. Click the model name below the slider to search by model or provider. Eigenwelt models appear in order of **Default**, **High**, then **Low**, with unclassified models last. A dial to the right of each Eigenwelt model shows its difficulty. Hover over the dial to see whether the model participates in automatic price selection. Models without a difficulty have a dotted circle.

When you choose a difficulty or pick a model by name, LegalWork remembers that choice for **New Chat** and **Home** on this device. A manual choice includes the thinking level. Each existing chat keeps its own selection. The personal Assistant has a separate preference. If a project does not allow your choice, LegalWork uses an available option there and keeps your preference for other projects.

Picking any model from the list replaces the dial with its name, even if you pick the same model the slider selected. If the model offers thinking levels, choose a level beside its name. Click the name and select **Use defaults** beside the dial to switch back.

Only admins can set slider defaults. LegalWork uses the firm's default for the selected position when available. Otherwise, it selects the model with the lowest weighted price. The Model API ranks the models by price. The dial compares enabled Eigenwelt models across the regions your firm allows. Models disabled for your firm, seat or project are excluded. Models connected through your own provider are available for manual selection only.

In the Model API, admins open **Models > Default models** and choose any enabled Eigenwelt model for each position. The dial next to a model shows its usual difficulty. You can assign it to another position or use it for several positions. Select **Automatic** to restore price selection. Click **Save changes**.

The **Members & plans** table shows each member's model access. Use **Edit > Model access** to change it. All three levels are available by default. A default model still needs to be available to the member. Refresh the models in **Settings > AI Providers** after a change.

Without model classes, the regular picker sets the default for new regular chats. The personal Assistant also has model and thinking settings under **Customize assistant > Advanced**. See [Personal Assistant](assistant.md).

When upgrading from the earlier engine, LegalWork keeps custom providers and their selected models. You do not need to recreate a provider. Models you excluded from that provider stay excluded.

Team AI Connectors can limit which models are available. LegalWork starts with those limits in place; your team does not need to choose **All Models**. Only models allowed by both the team and your project's selection remain available. If a saved chat uses an excluded model, choose an allowed model in its model picker. Other permitted connections remain available. If no models remain on a connection, ask your team administrator to check its allowed models or use another permitted connection.

Older Azure Cognitive Services and Google Vertex Anthropic settings move to **Azure** and **Google Vertex**. Saved endpoints, API keys in those settings, selected models and provider restrictions carry forward. This also repairs settings already transferred by an earlier upgrade. Choose the connected model in the chat's model picker after upgrading.

For LM Studio, choose **Local model** and select **LM Studio**. Use its OpenAI-compatible base URL (usually `http://localhost:1234/v1`). If LM Studio requires authentication, enter its API token in the provider form and leave authentication enabled. Select **Load models**, choose a model and save the connection. LegalWork checks model discovery before saving. If that check fails, correct the URL or token and retry in the same form.

LegalWork no longer scans the default LM Studio port every 30 seconds. To keep the model list up to date, turn on **Refresh this list automatically** for the connection you use.

Saved custom providers that are not active can still appear in **Settings > AI Providers** as **Not connected**. If an earlier setup left a separate unused entry, open the actions menu next to that exact entry and choose **Disconnect**. Leave the working entry connected.

Keys can originate from a settings connection, environment variables or managed configuration. The AI Providers page identifies their source. An environment-managed connection may not be removable through the ordinary disconnect button; change it at the source instead. Store service secrets under **Settings > Secrets** when the relevant integration needs environment variables. Never paste a secret into a prompt as a setup shortcut.

## Choose an Eigenwelt plan or use your own AI

During setup, **Use LegalWork for free** appears below the three paid plans: **Plus**, **Pro** and **Max**. Choose **I bring my own model** to connect your own AI subscription, API key or local model; your provider bills its usage separately.

All three paid plans include collaboration and hosted AI. Per seat, Plus includes €30 of monthly AI usage, Pro €100 and Max €210. The monthly subscription prices are €40, €100 and €200. With yearly billing, the monthly equivalents are €30, €90 and €190, charged as €360, €1,080 and €2,280 per seat per year. Subscription prices exclude VAT.

The comparison keeps subscription prices, included usage, trial buttons and a short feature list visible together. Each card lists the premium model names directly. Choose **View all features** on any card to open its full list, including team sync for Tasks, Workflows and files, matter management, Word and Excel add-ins, and Outlook integration. Pro and Max also include the admin dashboard and priority support. Close the details dialog to return to the comparison; your billing choice is kept. The comparison adjusts its spacing to the window size. Smaller windows and mobile screens allow scrolling as needed.

Use **Yearly** or **Monthly** below the plan-screen heading to compare subscription prices. Each card shows its **Included AI usage** in a separate block; this monthly allowance stays the same for either billing period. Your chosen billing period carries into the plan review, where you can adjust it and see the total before checkout. In German, all three full feature lists also include **Verschwiegenheitsvereinbarung nach § 203 StGB**.

Select a plan to review the billing period, seat count, total and trial details before opening checkout. In the German interface, the count is labeled **Nutzer**; use **Nutzer hinzufügen** or **Nutzer entfernen** to adjust it. The first eligible subscription offers seven days for a separate €1 trial fee, with €30 of AI usage for one user on any plan. Inviting a teammate requires starting the paid subscription early. Availability is confirmed in checkout. Existing subscriptions retain their current prices, usage limits, custom grants and access; trials already started keep their original allowance. New Plus subscriptions use EU models by default; model administration, shared storage administration, firm policies and custom usage controls require Pro or Max. Billing and paid teammate invitations remain available on Plus. Existing Sync subscriptions remain recognized; Sync is no longer offered as a new plan. Open **Settings > Account** to review your current firm and manage its subscription.

When your firm changes from Plus to Pro, **Settings > Account** receives the new plan and included usage on the next account refresh. Usage already consumed in the current period still counts toward the new allowance. A higher custom allowance is kept. Updating the app brings the latest plan descriptions and support for Max.

## Model behavior

Reasoning and other model behavior controls depend on the selected model. Only use the options the picker actually exposes. Increasing reasoning can increase latency and usage. Changing the selected model does not install a missing connector, authorize a folder or enable a native capability.

**Settings > Personalisation** controls custom instructions, response personality and legacy memory cleanup. These are distinct from choosing a model. See [Settings and privacy](settings-privacy.md).

## Fusion

Fusion asks additional models for candidate answers and lets the main agent synthesize their work. Use the **Fusion** control beside the composer to enable it and select up to three candidate models. Configure default choices through the Fusion settings associated with AI Providers. The main conversation model remains responsible for the final answer.

Fusion is intended for substantial work; ordinary follow-ups may stay with the main agent. With no Fusion models selected, the app reports the missing setup and sends the message normally. Multiple candidate runs can increase time and cost. This documentation makes no universal accuracy or cost-savings guarantee: evaluate the result for your task.

## Data and usage

When upgrading from v1, LegalWork transfers saved provider logins and API keys into its current connection store, including when it creates a new chat database. Existing connections are kept, and disconnecting an imported account prevents it from being imported again on restart. An expired or revoked credential still needs to be renewed in **Settings > AI Providers**.

Saved **Azure Cognitive Services** and **Google Vertex Anthropic** connections transfer to **Azure** and **Google Vertex**, including their separately saved keys and sign-ins. If you saved connections under both the older and current names, LegalWork keeps the connection under the current name.

An authentication error belongs to the provider selected for that request. A custom provider rejecting its API key does not require you to sign into your Eigenwelt account again.

Requests are sent to the model provider you select. Connecting a local model can keep model inference local, but connected services and other tools can still make network requests. Account access, subscription entitlements and provider credentials are separate sources of availability. **Settings > Account** shows the signed-in firm's plan and usage; external provider billing is governed by that provider.

## Document recognition and review models

In builds exposing **Document recognition providers (OCR)** under AI Providers, choose how scanned pages and images are read. Download the offered local model before using it, or configure a supported custom provider with its endpoint, model and credentials. Test the connection with the supplied sample, then check the selected default. Provider choice determines whether document images leave the computer. A chat-model change does not automatically change OCR.

### Cloud OCR through your Eigenwelt subscription

With an Eigenwelt firm account, LegalWork reads scans with cloud OCR by default while your firm offers it. Your firm's platform chooses the OCR model for its region. **Settings > AI Providers > Document recognition providers (OCR)** shows it under **Cloud OCR** with the model's name and, below its status, the provider and region, for example **Provided by** a provider **· Region EU**. No key or endpoint is needed: your Eigenwelt subscription provides access, and each recognized page counts toward your usage. Whenever cloud OCR cannot read, for example because an administrator turned it off, LegalWork reads scans with the model marked **Fallback** instead, and returns to cloud OCR once it is offered again. The fallback is the model you used before cloud OCR, or **Fast · Local**.

To keep scans on this computer even while cloud OCR is offered, open **Settings > AI Providers > Document recognition providers (OCR)** and choose **Use as default** for a local model. To return to cloud OCR, choose **Use as default** on the cloud OCR model; the model you used until then becomes the fallback. A default set by your firm applies instead of your own choice. If you chose cloud OCR in an earlier version, that choice carries over.

The status explains what is missing. **Sign in to use cloud OCR** means the firm account is disconnected; the model then shows as **Eigenwelt cloud OCR**. **Not available for your firm** means an administrator turned **Document OCR** off on the platform's **Models** page, the firm's region is off there, or the firm's plan does not include premium models. **Cloud OCR is unavailable** means the service cannot be reached right now; try the sample again later. LegalWork never switches to another region or to a custom provider on its own. If your firm's platform does not offer cloud OCR, the model is not shown.

Cloud OCR sends each page as a single-page PDF to the provider shown, in its region, and returns the page text. A page from a PDF is sent as it is, without the document's other pages, title or author, bookmarks or attachments. A scanned image, a page that cannot be copied out of its PDF (for example from a password-protected file) and a page larger than 8 MB (for example a high-resolution colour scan) are sent as an image inside a single-page PDF, reduced to fit. Eigenwelt stores neither the page nor the text. Cloud OCR returns text without word positions, so review citations point to the page rather than a highlighted area. For PDF reading, cloud OCR recognizes up to four pages at once; local OCR reads one page at a time.

The Windows desktop app includes the runtime dependencies for its fast local OCR engine. You do not need to install Python, Visual Studio, or a separate Visual C++ runtime package. Download the recognition model from this settings page before using local OCR.

**Higher quality · Local** is an optional download on Apple Silicon Macs and x64 Windows PCs. Open **Settings > AI Providers > Document recognition providers (OCR)**, open the actions menu for **Higher quality · Local**, and choose **Download model**. On Windows, the model and its runtime download about 1.85 GB; shared text and layout models are added only if missing. The size appears before download, and progress shows the current file's transferred bytes. Choose **Cancel** to stop. Choose **Download model** again to retry; completed, verified files are reused, including after an app restart. An interrupted file is downloaded again.

**Download local models automatically** covers the small model and shared layout model. It never starts the higher-quality model download, even if that model was previously selected. Downloading the higher-quality model does not change your default: after setup, use its actions menu to **Test sample**, then **Use as default** when you want it used for OCR. Windows ARM64 remains unsupported for the higher-quality model.

The separate local layout model identifies page regions and reading order where supported. Inspect its download/error state as well as OCR readiness. Recognition and layout can be incomplete independently; neither guarantees correct handwriting or table reconstruction. See [Tabular Review](reviews.md) for how this affects evidence.

Newer AI Providers pages also expose JEV/SystemOne models for structured review questions. They are separate from chat providers. Managed Eigenwelt models depend on firm subscription, region permission and model enablement. A custom JEV-compatible provider uses its own endpoint/key and available model IDs. Test the intended model and check its status. Review defaults belong under **Settings > Tabular Review**; saved reviews retain their own selection.

Microsoft Decision 1.1 is available through Eigenwelt in the EU and US. Models enabled by your firm appear under SystemOne with the region shown. They use your existing subscription sign-in; you do not need an Azure API key. Microsoft Decision costs **€0.05 per million input tokens**, with free output, in both regions; usage counts toward your subscription's AI allowance. Existing review selections remain valid. Check the model's current name and status before starting a review. An unavailable model does not automatically switch to another region or provider. The TypeSafe preset continues to connect directly to TypeSafe.

Related: [Evaluations](evaluations.md), [Integrations](integrations.md), [Troubleshooting](troubleshooting.md).
