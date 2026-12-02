---
name: visualize
description: "Show a visual or an interactive tool in the conversation. Use for diagrams, maps, charts, spatial explanations, project architecture, comparisons, mockups and working simulations such as clocks. Use proactively when an illustration or an adjustable input would make an explanation easier to understand. An explicit request for a webpage, application or downloadable file asks for that deliverable."
---

# Visual answers in FlowChat

## Output contract

Use the current artifact and reference formats in every new response. Write figures under `openbitfun://current-session/artifacts/visualizations/v2/`. Put an inline reference on its own line only as `visualize{"path":"openbitfun://current-session/artifacts/visualizations/v2/<slug>.html"}`. Do not use the legacy `visualizations/v1/` namespace, and do not emit a fenced `visualize{"path":...}` line. Existing v1 figures remain readable when a user asks to revise or reuse one, but new writes and new references must use v2.

Choose the format from what the reader needs to see or do.

- Use a Markdown table for a comparison the reader can understand by scanning rows and columns.
- Use a native OpenUI figure for visual output inside the conversation. This is the default for charts, tables, diagrams, architecture views, maps, simulations, comparisons and interactive explanations. Desktop and mobile readers evaluate the OpenUI source into NSH components, so controls, layout, theme and accessibility stay native.
- Use a fenced `mermaid` diagram only when the user explicitly asks for Mermaid or when a plain text diagram is the complete requested deliverable. A visual answer that needs interaction belongs in a native OpenUI figure.
- For an explicitly requested standalone webpage, implement it in the workspace and link the entry file.

For a layered overview, draw the endpoints of the actual edges in an OpenUI `Svg`. If the dependencies are between layers, use one node per layer and connect them with `Line` or `Path`. List member packages in the selected layer's details. Use `$state` and `@Set` when selecting a layer changes the highlighted path. Use Mermaid only for an explicitly requested text diagram.

## Native OpenUI figures

Write one session artifact whose body is a native OpenUI envelope. The outer figure keeps the existing artifact URI and replay contract. Its JSON payload carries the OpenUI program, which the NSH reader renders without a WebView.

    <figure data-openbitfun-visualize>
      <figcaption>Architecture</figcaption>
      <script type="application/json" data-openbitfun-openui>
      {"kind":"openui-lang","content":"root = Col([title, diagram])\ntitle = Title(\"Architecture\", \"lg\")\ndiagram = Svg([Rect(10,10,220,48,\"surface\",\"border\",1,1,8), SvgText(\"Runtime\",120,38,14,\"foreground\",\"middle\",\"semibold\")], \"0 0 240 80\")"}
      </script>
    </figure>

The OpenUI program is plain text inside the JSON `content` string. Use the component signatures in `references/components.md` and the OpenUI library. Keep state in `$variables`, derive repeated content with `@Each`, and use `@Set` or `@ToAssistant` for actions. Use `Svg`, `G`, `Rect`, `Line`, `Path`, `Polygon` and `SvgText` for diagrams instead of writing raw SVG or JavaScript.

For a time series, use Chart with ordered observations, a time column, numeric series and explicit units. Use Table for detailed values. Map presents saved coordinates and place links. Use sourced geometry in Svg when a geographic drawing is needed. Keep data in the sealed program and drive controls with OpenUI state. Use native components for every inline figure, including revisions of historical HTML.

Write the complete artifact with one Write payload whose first line is +++ followed by its v2 URI. A direct JSON object with kind, content and optional title and values also works. Read the receipt. If publication fails, repair the same URI before replying. FlowChat attaches the published figure automatically.
