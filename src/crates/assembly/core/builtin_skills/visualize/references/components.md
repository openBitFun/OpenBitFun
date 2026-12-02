# OpenUI figure component contract

Use the v2 visualization artifact namespace for every new figure. Never write a new figure under `visualizations/v1/`.

## Native OpenUI source

For a generated UI, use the native OpenUI envelope. The viewer evaluates the `content` program with the same NSH component library used by GenerativeUI. This covers responsive layouts, controls, charts, tables, maps, diagrams, simulations, state and actions without mounting a WebView.

    <figure data-openbitfun-visualize>
      <figcaption>Release pipeline</figcaption>
      <script type="application/json" data-openbitfun-openui>
      {"kind":"openui-lang","content":"root = Col([Title(\"Release pipeline\", \"lg\"), steps])\nsteps = Row([build, test, ship], 3, \"center\")\nbuild = Card([Title(\"Build\", \"md\"), Text(\"Compile the application\", \"sm\")])\ntest = Card([Title(\"Test\", \"md\"), Text(\"Run the checks\", \"sm\")])\nship = Card([Title(\"Ship\", \"md\"), Text(\"Publish the release\", \"sm\")])"}
      </script>
    </figure>

The JSON object requires `kind: "openui-lang"` and a non-empty `content` string. Keep the source self-contained and offline. Use the generated component signatures in `src/nsh-ui/src/genui/genuiSignatures.ts`. OpenUI uses positional component arguments, `$state` variables, `@Each` for derived lists and the action steps `@Set`, `@Reset`, `@ToAssistant`, `@OpenUrl` and `@CopyToClipboard`.

For commit and pull-request trends, use one ordered row per period. This example uses a shared time axis and two numeric series. Supply observed counts and explain which date each series uses.

    root = Col([Title("Activity by month"), chart, table])
    rows = [{month: "Jan", commits: 12, prs: 4}, {month: "Feb", commits: 18, prs: 6}]
    chart = Chart("line", rows, "month", ["commits", "prs"])
    table = Table(["month", "commits", "prs"], @Each(rows, "r", [r.month, r.commits, r.prs]))

Chart accepts bar, line, area, pie and donut, plus scatter for points on a categorical axis. For a continuous numeric X axis, position points with Svg. Use MapMarker(label, latitude, longitude) for saved places. Use native Svg with verified geometry when the answer needs a basemap. Use SegmentedControl with a state variable to switch between periods or measures.
