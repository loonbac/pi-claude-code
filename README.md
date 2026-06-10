# pi-claude-code

Extensión para [Pi Code Agent](https://pi.dev) que envuelve la **CLI de Claude Code** (`claude`) y enruta el tráfico de los modelos a través de ella, en lugar de usar directamente la API HTTP de Anthropic. Puedes usar la interfaz, herramientas y agentes de Pi mientras te autenticas y facturas a través del método que `claude` tenga configurado (plan Pro/Max, Bedrock, Vertex, o API key).

Este plugin es un **port** (adaptación) del plugin original [`@khalilgharbaoui/opencode-claude-code-plugin`](https://github.com/khalilgharbaoui/opencode-claude-code-plugin) — creado por [Khalil Gharbaoui](https://github.com/khalilgharbaoui) para [opencode](https://opencode.ai) — llevado al ecosistema de Pi Code Agent.

---

## TL;DR

```bash
# 1. Asegúrate de tener `claude` instalado y autenticado
claude --version

# 2. Clona e instala la extensión
git clone https://github.com/loonbac/pi-claude-code.git ~/.pi/agent/extensions/pi-claude-code

# 3. Reinicia Pi y selecciona un modelo `claude-code` con `/model`
```

La extensión se registra automáticamente como el proveedor `claude-code` con todos los modelos de Claude Code y sus variantes de razonamiento.

---

## Prerrequisitos

- [Pi Code Agent](https://pi.dev) instalado
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) instalado y autenticado (`claude` en tu `$PATH`)

---

## Instalación

### Desde GitHub (recomendado)

```bash
git clone https://github.com/loonbac/pi-claude-code.git ~/.pi/agent/extensions/pi-claude-code
```

Pi detecta automáticamente las extensiones en `~/.pi/agent/extensions/`. No necesitas configuración adicional.

### Como paquete de Pi

```bash
pi install git:github.com/loonbac/pi-claude-code
```

### Desarrollo local

```bash
git clone https://github.com/loonbac/pi-claude-code.git
cd pi-claude-code
pi install .
```

---

## Modelos

La extensión registra automáticamente los siguientes modelos. Aparecen en el selector de modelos sin configuración adicional.

Para usarlos, selecciona `claude-code/<modelo-id>` con `/model` o `--model`.

| ID | Nombre | Contexto | Salida máxima | Variantes de razonamiento |
|---|---|---|---|---|
| `claude-haiku-4-5` | Claude Haiku 4.5 | 200K | 8,192 | – |
| `claude-sonnet-4-5` | Claude Sonnet 4.5 | 1M | 16,384 | low / medium / high / xhigh / max |
| `claude-sonnet-4-6` | Claude Sonnet 4.6 | 1M | 16,384 | low / medium / high / xhigh / max |
| `claude-opus-4-5` | Claude Opus 4.5 | 1M | 16,384 | low / medium / high / xhigh / max |
| `claude-opus-4-6` | Claude Opus 4.6 | 1M | 16,384 | low / medium / high / xhigh / max |
| `claude-opus-4-7` | Claude Opus 4.7 | 1M | 16,384 | low / medium / high / xhigh / max |
| `claude-opus-4-8` | Claude Opus 4.8 | 1M | 16,384 | low / medium / high / xhigh / max |
| `claude-fable-5` | Claude Fable 5 | 1M | 128,000 | low / medium / high / xhigh / max |

> El ID del modelo se pasa directamente a `claude --model`, por lo que cualquier modelo que acepte la CLI de Claude Code funciona.

---

## Configuración

La extensión funciona con valores predeterminados sensatos. No necesitas escribir ninguna configuración.

Si deseas personalizar el comportamiento, puedes agregar opciones en el bloque `provider.claude-code.options` de `~/.pi/agent/settings.json` o `.pi/settings.json`:

```json
{
  "provider": {
    "claude-code": {
      "options": {
        "cliPath": "claude",
        "skipPermissions": true
      }
    }
  }
}
```

### Opciones disponibles

| Opción | Tipo | Valor por defecto | Descripción |
|---|---|---|---|
| `cliPath` | `string` | `$CLAUDE_CLI_PATH` o `"claude"` | Ruta al binario de `claude` |
| `cwd` | `string` | `process.cwd()` | Directorio de trabajo para el proceso de la CLI |
| `skipPermissions` | `boolean` | `true` | Pasa `--dangerously-skip-permissions` a `claude` |
| `permissionMode` | `string` | — | Modo de permisos: `acceptEdits`, `auto`, `bypassPermissions`, `default`, `dontAsk`, `plan` |
| `thinking` | `boolean` | `true` | Habilita `--thinking enabled` para razonamiento extendido |
| `thinkingDisplay` | `string` | `"summarized"` | Controla `--thinking-display`: `summarized`, `omitted`, `none` |
| `disallowedTools` | `string[]` | — | Lista de herramientas de Claude que se deshabilitan |
| `compactionModel` | `string` | `"claude-haiku-4-5"` | Modelo usado para `/compact` |
| `debug` | `boolean` | `false` | Muestra logs de depuración en stderr |

---

## Cómo funciona

1. **Registro del proveedor**: Al cargarse, la extensión usa `pi.registerProvider()` para registrar el proveedor `claude-code` con una función `streamSimple` personalizada.
2. **Proceso de larga duración**: Por cada sesión de Pi, se inicia un proceso de `claude` que permanece activo entre turnos. La CLI mantiene su estado de conversación nativamente.
3. **Traducción de formato**: Los mensajes de Pi se convierten al formato `stream-json` que entiende la CLI de Claude Code. Las respuestas de la CLI (texto, pensamiento, llamadas a herramientas) se traducen a eventos que Pi puede procesar.
4. **Mapeo de herramientas**: Las herramientas integradas de Claude Code (`Bash`, `Read`, `Write`, `Edit`, etc.) se mapean a las herramientas equivalentes de Pi, incluyendo la conversión de nombres de parámetros (ej. `file_path` → `path`, `old_string` → `oldText`).
5. **Limpieza**: Cuando la sesión de Pi termina, todos los procesos hijos de `claude` se eliminan automáticamente.

---

## Créditos

Este plugin es un port del excelente trabajo de [Khalil Gharbaoui](https://github.com/khalilgharbaoui), quien creó el plugin original [`@khalilgharbaoui/opencode-claude-code-plugin`](https://github.com/khalilgharbaoui/opencode-claude-code-plugin) para [opencode](https://opencode.ai).

El plugin original maneja aspectos más avanzados como proxy MCP selectivo, cuentas múltiples, auto-continuación inteligente, y registro de cambios. Este port conserva la funcionalidad central (streaming de la CLI, sesiones de larga duración, mapeo de herramientas) y la adapta al sistema de extensiones de Pi Code Agent.

---

## Licencia

MIT
