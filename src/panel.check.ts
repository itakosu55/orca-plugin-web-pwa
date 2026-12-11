import { defineCheck } from "orca/testing";

export default defineCheck({
  defaultPort: {
    settings: {
      language: "en",
      httpsPort: 8443,
      proxyPort: 16769,
      upstreamPort: 16768,
      autoManageTailscaleServe: false
    }
  },
  customAppName: {
    settings: {
      language: "en",
      appName: "Workstation Orca",
      shortName: "WS Orca",
      httpsPort: 8443,
      proxyPort: 16770,
      upstreamPort: 16768,
      autoManageTailscaleServe: false
    }
  },
  japaneseUi: {
    settings: {
      language: "ja",
      httpsPort: 8443,
      proxyPort: 16771,
      upstreamPort: 16768,
      autoManageTailscaleServe: false
    }
  }
});
