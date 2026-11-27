---
name: donde-quede
description: Guarda o recupera en qué punto quedó el proyecto QR Emergencias entre conversaciones. Úsala cuando el usuario diga "guarda dónde quedamos", "cierra la sesión", "terminamos por hoy", "anota esto para la próxima", o al empezar pregunte "¿dónde quedé?", "¿en qué íbamos?", "¿qué falta?". También úsala al terminar un bloque grande de trabajo.
---

# Dónde quedé

Mantiene un único archivo de estado que Claude Code carga solo al iniciar cada
conversación (vía `MEMORY.md`), para retomar el proyecto sin repetir contexto.

Archivo de estado:
`C:\Users\Camil\.claude\projects\c--Users-Camil-OneDrive-Desktop-Dashlab-qr-emergencias-app\memory\estado-proyecto.md`

## Modo GUARDAR (al cerrar o tras un avance)

1. Reúne hechos, no suposiciones:
   - `git log --oneline -10` y `git status --short`
   - Lo hecho, decidido y pendiente en ESTA conversación.
2. Lee el archivo de estado actual (si existe) para conservar pendientes que sigan vigentes.
3. Sobrescribe el archivo con este formato (fechas absolutas, AAAA-MM-DD):

```markdown
---
name: estado-proyecto
description: Dónde quedó el proyecto QR Emergencias en la última sesión y qué sigue
metadata:
  type: project
---

**Última sesión:** AAAA-MM-DD — <tema en una línea>
**Último commit:** <hash> <mensaje>  |  **Cambios sin commit:** <sí/no y cuáles>

## Hecho en la última sesión
- ...

## Pendiente / siguiente paso (en orden)
1. ...

## Decisiones tomadas (no volver a discutir)
- ... **Por qué:** ...

## Bloqueos o dudas abiertas
- ...
```

4. Verifica que `MEMORY.md` (misma carpeta) tenga la línea
   `- [Estado del proyecto](estado-proyecto.md) — dónde quedé y qué sigue`; si no, agrégala.
5. Confirma al usuario en 2–3 líneas qué quedó anotado como siguiente paso.

Máximo ~40 líneas: es una nota de traspaso, no un historial. Lo que ya está en
git (código, commits) no se copia; solo se referencia.

## Modo RECUPERAR (al empezar)

1. Lee el archivo de estado.
2. Contrástalo con `git log --oneline -5` y `git status --short`: si hay commits
   posteriores a la fecha anotada, menciónalo (el archivo puede estar desactualizado).
3. Responde: dónde quedó, el siguiente paso concreto y si hay algo bloqueado.
   Ofrece continuar con el paso 1 del pendiente.
