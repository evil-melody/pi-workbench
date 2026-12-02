# Architecture Diagram Patterns & Design System

Reference for the `fireworks-tech-graph` skill. Load when deciding layout,
picking a pattern, or styling a diagram.

## 1. When to use which pattern

| User ask | Pattern | Layout |
|---|---|---|
| "画一下我们系统/服务架构" | Layered architecture | Horizontal layers top→bottom |
| "微服务怎么连的" | Service map | Services as nodes, async/sync edges |
| "用户请求从进来到返回" | Data/request flow | Left→right flow, numbered edges |
| "组件之间依赖" | Dependency graph | Nodes + directed edges, no strict layers |
| "这个时序/调用链" | Sequence | Vertical lifelines (model as layers + ordered edges) |
| "部署在云上哪些资源" | Cloud topology | Group boxes (VPC / region) around nodes |

If the user only says "架构图", default to **layered architecture** and ask
1–2 clarifying questions only when the components are genuinely unknown.

## 2. Building the spec

The generator consumes a JSON spec (see `gen_arch_svg.py` docstring). Flow:

1. Identify components and their tier (client / gateway / service / data / infra).
2. Organize into `layers` (top = entry, bottom = storage).
3. List `edges` between node `id`s (direction = data/control flow).
4. Wrap shared-infra nodes in `groups` (e.g. "AWS VPC", "K8s Cluster").
5. Run the script, present the SVG.

### Minimal example
```json
{
  "title": "Order Service",
  "layers": [
    {"name": "Client", "nodes": [{"id": "web", "label": "Web"}, {"id": "mob", "label": "Mobile"}]},
    {"name": "Gateway", "nodes": [{"id": "gw", "label": "API Gateway"}]},
    {"name": "Service", "nodes": [{"id": "order", "label": "Order Svc"}, {"id": "pay", "label": "Payment"}]},
    {"name": "Data", "nodes": [{"id": "db", "label": "PostgreSQL"}, {"id": "mq", "label": "Kafka"}]}
  ],
  "edges": [
    {"from": "web", "to": "gw"}, {"from": "mob", "to": "gw"},
    {"from": "gw", "to": "order"}, {"from": "order", "to": "pay"},
    {"from": "order", "to": "db"}, {"from": "order", "to": "mq", "label": "event"}
  ],
  "groups": [{"name": "AWS VPC", "members": ["gw", "order", "pay"]}]
}
```

## 3. Design system ("fireworks" theme)

- **Background**: deep navy radial gradient (`#1B2440` → `#070B16`) with faint
  scattered "spark" dots — evokes a night sky / fireworks burst.
- **Layers**: each layer auto-assigned a vibrant color cycling through
  rose / amber / yellow / cyan / blue / violet / green / pink.
- **Nodes**: rounded rect, vertical gradient (lighter top), soft outer glow,
  white label, 1px light stroke.
- **Edges**: curved bezier connectors, semi-transparent blue with glow and an
  arrowhead; optional edge `label` for protocol/transport (HTTPS, gRPC, event).
- **Groups**: dashed rounded bounding box + name tag, drawn behind nodes.
- **`light` theme**: same structure on a light background with softer fills and
  dark text — for documents/print.

### Styling rules
- Keep node labels short (2–4 words). Long names → use `id` shorthand + comment.
- One edge per relationship; avoid crossing lines where possible (order layers to
  minimize crossings).
- Use `groups` only when infra truly shared; don't box every layer.
- Edge `label` only when the transport/protocol matters.

## 4. Output & presentation

- Write the SVG to a file in the user's working directory (e.g. `arch.svg`).
- Present it with `present_files` so it opens in the preview panel.
- Optionally also render an inline preview with the Visualizer `show_widget`
  (read_me module `diagram`) for quick viewing in-chat — the saved SVG is the
  artifact the user keeps.
