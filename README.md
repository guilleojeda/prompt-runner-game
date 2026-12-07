# Robot Runner: A puro prompt

Juego de Guille Ojeda para aprender a configurar agentes de inteligencia artificial. El participante configura las habilidades e instrucciones de un agente real y pulsa Probar. La interfaz bloquea la edición mientras se calcula el intento; después reproduce una animación si estaba habilitada y muestra el resultado.

**Portada:** [Robot Runner: A puro prompt](https://robotrunner.guilleojeda.com/). **Juego:** [Jugar](https://robotrunner.guilleojeda.com/jugar). **Privacidad:** [Leer la política](https://robotrunner.guilleojeda.com/privacidad).

**Estado del proyecto:** beta pública gratuita en español, con interfaz web adaptable a computadora y celular, registro abierto, email verificado y 100 intentos diarios por cuenta. Incluye acceso Cognito, borrador y robots guardados por cuenta, y ejecución real del nivel principal con recompensa, llave y puerta mediante AgentCore Runtime, Strands y Bedrock. Probar guarda la configuración visible y fija el intento; la animación opcional presenta las acciones guardadas antes del resultado. El historial propio permite volver a ver intentos del contrato vigente, inspeccionar sus decisiones, comparar victorias cargadas y recuperar una configuración anterior para probarla de nuevo. Los límites de comprobación en teléfono están en [plataforma](docs/intent/plataforma.md).

La portada (`apps/web/index.html`), el juego (`apps/web/jugar/index.html`) y privacidad (`apps/web/privacidad/index.html`) son HTML estático dentro de `apps/web/` y comparten build y hosting. El sitio usa `https://robotrunner.guilleojeda.com/` como portada, `/jugar` para el juego y `/privacidad` para la política. Las capturas en `apps/web/public/screenshots/` muestran los componentes reales renderizados localmente con una configuración de ejemplo. La portada se puede abrir localmente en `http://localhost:5173/` y el juego en `http://localhost:5173/jugar`, sin credenciales.

## Desarrollo local

Usar la versión de Node indicada en `.nvmrc` y npm. Desde la raíz:

```sh
npm ci
npm run dev
```

Vite sirve la portada en `http://localhost:5173/` y el juego en `http://localhost:5173/jugar`. El retorno local de Cognito es `http://localhost:5173/jugar` y el cierre de sesión vuelve a `/`. Para probar el acceso real con el mismo ambiente publicado:

```sh
VITE_AUTH_CONFIG_URL=https://robotrunner.guilleojeda.com/auth-config.json npm run dev
```

El servidor de desarrollo obtiene la configuración pública y adapta los retornos a localhost; usa la misma API y los mismos datos del ambiente publicado. Sin esa configuración, la web informa que no puede iniciar el acceso. Para ejecutar los mismos controles que GitHub Actions, sin credenciales AWS, configurar verificadores ficticios explícitos para la síntesis local del monitor:

```sh
MONITORING_BASIC_AUTH_SHA256="$(node -e "process.stdout.write(require('node:crypto').createHash('sha256').update('monitor:fixture-only-password').digest('hex'))")" \
MONITORING_API_KEY_SHA256="$(node -e "process.stdout.write(require('node:crypto').createHash('sha256').update('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef').digest('hex'))")" \
npm run check
```

El comando verifica formato, lint, tipos, pruebas del motor, agente, persistencia, API, interfaz e infraestructura, los builds y la síntesis CDK. Usa un transporte de prueba explícito para el modelo: no llama a Bedrock ni necesita credenciales AWS o enviar correo. Ambos valores anteriores son fixtures ficticios y sólo sirven para controles locales o de PR; nunca deben configurarse como acceso real. `apps/monitoring-web/` y `apps/monitoring-api/` contienen el monitor privado; `apps/web/` contiene la web, `apps/api/` la API y el arranque, `apps/runner/` el ejecutor en Runtime, `shared/` los contratos y el motor, e `infra/` la infraestructura. El lockfile fija las versiones instaladas; `.work/` conserva evidencia local y está excluido de Git.

## Acceso

El registro y la recuperación se realizan en las páginas de Cognito en español, con email y contraseña. La cuenta se habilita después de confirmar el código recibido. Si abandonaste la confirmación, podés retomarla desde la opción de cuenta pendiente en la web: usá el código recibido o solicitá otro, y después iniciá sesión. El User Pool está configurado para enviar los códigos mediante SES desde `hello@dondeaprendoaws.com`, con el asunto **Tu código de verificación para el juego** y una instrucción en español para usarlo en la pantalla donde lo solicitaste. Entrar con contraseña no envía otro correo. La disponibilidad y el ritmo de entrega dependen del estado y las cuotas efectivos de SES.

Una recarga conserva la sesión en la misma pestaña. Si ya no hay una sesión válida, se vuelve a ingresar a la misma cuenta. Cerrar sesión elimina el estado local, revoca la renovación y cierra la sesión administrada de Cognito. Los detalles y límites están en [acceso y entrega](docs/architecture/acceso-y-entrega.md).

## Monitor administrativo

El [dashboard privado](docs/intent/monitoreo.md) usa un stack propio `PromptRunnerMonitoring`. Muestra registrados y nuevos con email confirmado, intentos usados por usuario en 24 horas/3 días/7 días y puntaje máximo, en una tabla de diez columnas ordenables. También muestra el gasto calculado de Bedrock total y por usuario en ventanas móviles de 24 horas, 3 días y 7 días, a partir del uso registrado y las tarifas guardadas por llamada. Activos cuenta los usuarios con un login registrado en esas ventanas, y Última sesión muestra su fecha de autenticación más reciente. La API registra ese dato al cargar el juego con una sesión validada, sin contar la renovación de tokens como otro ingreso; una cuenta sin fecha registrada conserva `N/A` en Última sesión. Se consulta al entrar, recargar y pulsar Actualizar, sin actualización automática.

La URL se obtiene del output `MonitoringUrl` de ese stack. El dashboard conserva Basic Auth con el usuario `monitor` y la contraseña configurada por el operador. También se puede consultar por HTTPS `GET /api/metrics` con el header `x-api-key`; esa key autoriza sólo esa solicitud exacta. Si se envía el header, su valor debe ser válido y Basic Auth no sirve como alternativa; sin el header se conserva el acceso Basic actual. La preparación, el uso seguro y la rotación de ambos accesos están en [acceso y entrega](docs/architecture/acceso-y-entrega.md#monitor-administrativo). Ninguno de los secretos forma parte del build web.

## Preparar el robot

La navegación **Preparar / Historial / Mis robots** muestra una superficie a la vez, tanto en teléfono como en escritorio. El editor conserva su texto, selección y guardados al navegar; al volver a Preparar se abren las habilidades activas. Las consultas conservan su origen y regreso, sin modificar el borrador.

En Historial, **Recientes** muestra las partidas cargadas y **Mejores** compara sólo sus victorias con puntaje conocido y registro completo. Cada fila ofrece **Abrir** y agrupa las demás consultas en **Más acciones**. Al volver se conservan la vista, las páginas y la referencia a la partida; **Cargar 20 más** amplía ambas vistas sin cargar toda la cuenta.

Si falla temporalmente una página del historial, se recupera automáticamente al minuto, conservando las anteriores y la vista elegida. Al ocultar la lista se pausa esa recuperación; volver retoma sólo la consulta pendiente. Un cursor inválido ofrece **Actualizar historial** para iniciar otra cadena, sin repetir el cursor rechazado.

Al abrir un resultado o consultar la configuración de una partida, la consulta se recupera al minuto sin otro clic ni pérdida de contexto. Si la configuración todavía espera el cierre del intento, se sigue comprobando mientras la consulta permanezca abierta. Cerrar termina su recuperación; los datos incompatibles no se repiten indefinidamente. Consultar una configuración no reemplaza tu robot. **Usar esta configuración** pide confirmar el reemplazo de las instrucciones y habilidades; sólo **Reemplazar mi robot** lo aplica. Cancelar conserva la consulta y tu robot.

Después de ingresar, podés habilitar habilidades del catálogo, escribir sus descripciones y editar las instrucciones. El editor guarda automáticamente después de una pausa breve y muestra el estado: esperá **Guardado** antes de cerrar el navegador para recuperar esos cambios al volver a ingresar. Los textos se conservan literalmente, incluso vacíos o equivocados. También se puede guardar sin habilidades habilitadas.

Si otra pestaña guardó antes, el editor conserva tus cambios y muestra un conflicto. Podés usar la versión guardada o decidir reemplazarla con tus cambios después de revisarla. Una nueva edición concurrente vuelve a producir un conflicto. Los fallos transitorios se recuperan automáticamente al minuto; si se perdió una respuesta de guardado, se consulta el servidor antes de decidir qué repetir.

Además del borrador activo, podés mantener varias configuraciones de robot con nombre. En **Mis robots**, seleccionar una copia muestra su contenido sin modificar el editor. Los fallos transitorios de lista, paginación y copia seleccionada se recuperan automáticamente al minuto mientras la consulta siga activa, conservando los datos válidos; las lecturas sanas no generan consultas periódicas. **Usar este robot** pide confirmar el reemplazo y sólo vuelve a Preparar tras confirmar el guardado; su aplicación se recupera automáticamente ante fallos transitorios y se cancela al abandonar su origen. **Más acciones** reúne **Renombrar** —sólo cambia el nombre—, **Reemplazar con mi robot actual…** —confirma y sustituye el contenido de esa copia— y **Eliminar copia…**, con confirmación por nombre. Si la respuesta de eliminación queda incierta, la biblioteca comprueba esa copia. Si todavía estás en la misma intención, volver a elegir **Eliminar copia…** consulta primero su versión; si la cancelaste, cambiaste de copia o saliste de Mis robots, **Comprobar eliminación** sólo consulta y hace falta confirmar otra vez para borrar. Un fallo o una respuesta de otra copia mantiene la comprobación pendiente. Si una copia histórica no puede leerse, podés confirmar de nuevo sólo su ID y versión conocida; si cambió, el servidor pide una nueva confirmación. **Guardar robot actual** abre el nombre para **Guardar una copia** con una identidad y captura propias. Cancelar antes del envío impide que una captura tardía escriba. Si la respuesta de creación queda incierta después de cancelar, **Comprobar guardado** consulta sólo la misma copia; no crea otra ni usa el borrador posterior. Editar el borrador no actualiza una copia por sí solo. Estas acciones no llaman al modelo ni consumen cuota; [experiencia](docs/intent/experiencia.md#configuraciones-de-robot-guardadas) detalla las versiones, la conciliación y la protección de escrituras enviadas.

Antes de configurar el robot se muestra una vista estática del recorrido completo. Cada campo de instrucciones o descripción muestra su contador de caracteres. El límite conjunto sigue siendo 65.536 bytes de JSON UTF-8, incluidos los contratos fijos; se avisa al acercarse al límite y no se truncan textos. Las copias pendientes del editor permanecen sólo en memoria: un cierre abrupto puede perder cambios que el servidor no confirmó. Como excepción transitoria, después de **Probar** se guarda en `sessionStorage` la clave de admisión, su versión, el snapshot exacto y la elección de Animación para recuperar una respuesta perdida; la referencia foreground conserva el intento cuyo cálculo o resultado aún se debe recuperar y pasa al nuevo intento al admitirlo. El servidor determina la recuperación: si el intento es terminal y `presentationComplete=false`, al volver se reproduce desde el principio aunque esta pestaña ya hubiera mostrado la animación. Si la confirmación del ACK falla temporalmente, el resultado queda disponible y la confirmación se recupera automáticamente al minuto; una respuesta incierta se comprueba antes de repetir el mismo ACK. Tras una recarga se vuelve a consultar el estado del servidor. La referencia foreground se elimina al confirmar el ACK sólo si aún corresponde a ese intento, al cerrar sesión o al cambiar de cuenta.

**Probar** confirma el guardado del contenido visible y fija una copia inmutable para ese intento. No hace falta esperar el autosave ni aplicar cambios por separado. Si hay conflicto, configuración inválida o ninguna habilidad habilitada, se informa la causa y no se admite un intento. Los detalles están en [datos](docs/architecture/datos.md).

## Probar y consultar resultados

Claude Sonnet 4.6 es el único modelo disponible para intentos nuevos, exclusivamente mediante Bedrock. Cada intento vigente conserva ese modelo y sus parámetros. Sonnet 5, GPT-5.6 Sol, Opus 5 y Opus 5.5 se implementarán en fase 12, después de SES; GPT-6 Luna y Sol siguen diferidos.

Sonnet 4.6 cuenta con verificación de inferencia nativa, victoria, continuidad y cancelación. Los errores conservan el intento y no cambian de modelo.

El único nivel vigente, `principal-puerta-v4` (contenido versión 5, reglas versión 4), tiene diez tramos: suelo, pozo, suelo, rama, barrera, plataforma y cuatro tramos de suelo. La salida libre está en la casilla 10 y el límite es de 24 acciones. La barrera está baja en turnos pares y alta en impares; la plataforma tiene un ciclo de tres turnos, con suelo cuando el turno deja resto dos al dividir por tres y pozo en los demás. Ese desfase evita que recoger la recompensa permita cruzarla caminando sin esperar; Saltar sigue siendo una alternativa válida. Hay una recompensa de 25 puntos en la casilla 2 y una llave sin puntos en la 6. **Agarrar objeto** recoge sólo el objeto de la casilla actual; pasar por allí no lo recoge. La llave abre automáticamente la puerta que impide entrar a la casilla 9 desde la 8. Al encontrarla cerrada, el robot puede retroceder hasta la llave y volver; intentar cruzarla no lo derrota, pero consume un turno. En la casilla 8, el agente ve que la puerta inmediata requiere la llave, sin recibir su ubicación. La observación también indica si mira a izquierda o derecha: empieza mirando a derecha y cada movimiento intentado actualiza esa orientación. Avanzar y Retroceder caminan; Saltar y Agacharse y avanzar reciben dirección; Nadar consume un turno sin mover al robot. Esperar deja pasar un turno sin moverse y permite que cambie el terreno periódico. Las descripciones explican las habilidades al agente, pero no cambian la física.

**Animación** comienza activada y su preferencia se guarda para la cuenta. Podés apagarla antes de Probar; el valor visible queda fijo para ese intento. Encendida, la web reproduce las acciones guardadas a velocidad fija antes de revelar el resultado. Apagada, muestra el resultado al terminar el cálculo. Desde el resultado o el historial podés iniciar otra reproducción completa sin llamadas al modelo.

Desde Probar hasta el resultado, la actividad ocupa el primer plano y se bloquean edición, nuevos intentos, navegación y cierre de sesión. Durante el cálculo podés cancelar; durante la reproducción no hay controles de pausa, avance, retroceso o salto. Si una llamada ya estaba en vuelo, su consumo se conserva aunque no se publique otra acción. Cerrar el navegador no cancela el trabajo del servidor. Al volver, recuperás el cálculo o la presentación según el resumen del servidor, sin crear otro intento. Un intento terminal con `presentationComplete=false` reproduce otra vez desde el principio; uno con `presentationComplete=true` abre el resultado directamente. La confirmación de presentación se recupera automáticamente sin botón manual ni bloqueo de Probar. Si iniciás otro intento, éste pasa a ser la referencia de recuperación; la confirmación anterior sigue pendiente por su propio ID, sin reemplazar la nueva actividad ni interrumpir una reproducción.

La cuota inicial es de cien intentos por día y cuenta al admitir, con reinicio a medianoche de Argentina. Un duplicado o rechazo previo no consume otra unidad; un error o cancelación posterior no devuelve la consumida. El resultado principal identifica fecha y origen, y distingue victoria, derrota, límite, cancelación y error técnico, con turnos, avance pertinente, recompensa y llave recogidas. Las acciones aparecen antes del desglose: volver al editor conserva el borrador vigente y los resultados históricos ofrecen también volver a la fila. El puntaje de las victorias tiene un desglose consultable, inicialmente cerrado, de base, objetos y descuentos por turnos y tokens. Detalles del agente reúne modelo, nivel, integridad, llamadas y categorías de tokens en un desplegable inicialmente cerrado. La derrota no adelanta una explicación de la causa; Ir a la última acción abre el paso correspondiente en el inspector, y Ver último paso facilita revisar otros cierres sin victoria. El puntaje de una victoria suma 25 si la recompensa está en el inventario y descuenta turnos y tokens usados. Un uso desconocido se muestra como tal y no produce un puntaje aparentemente exacto. Sólo las victorias con uso completo tienen puntos.

Los intentos del contrato vigente se pueden reproducir desde su registro. Después del resultado, **Inspeccionar decisiones** abre un mapa estático para el jugador: elegí una casilla donde decidió el robot o seguí todas las decisiones en orden. La lista de casilla y la ficha aparecen antes de la secuencia completa; en ambas listas, **Ver ficha seleccionada** permite ir a la ficha sin cambiar la selección ni repetir su consulta. Cada ficha prioriza **Observación → Acción elegida → Resolución** y muestra el nombre humano de la acción y su dirección conocida en español. El desplegable **Opciones y datos literales**, cerrado al abrir la ficha, conserva las acciones disponibles con sus IDs y descripciones y los datos públicos de elección y resolución, incluidos campos desconocidos. Una elección sin acción no consume un turno ficticio. El mapa completo no se envía al agente. Los prompts completos, los bodies de inferencia y el uso por llamada no se muestran en la ficha y permanecen privados para auditoría y puntaje. Aunque la API entrega `reason` y `status` de cierres sin acción, la ficha no muestra esos códigos literales y conserva el texto humano. La inspección no inicia otra inferencia ni consume cuota.

Si falla temporalmente el índice de decisiones o la ficha elegida, la consulta activa se recupera automáticamente un minuto después del fallo, sin límite total ni botón manual. Conserva selección y foco; recuperar una ficha no recarga el mapa sano. La página oculta o el acceso pausado suspenden las lecturas; cerrar o cambiar de contexto cancela la consulta anterior. Un dato incompatible o no encontrado se informa sin repetirlo indefinidamente, y una consulta sana no genera peticiones periódicas.

## Publicación

Los pull requests ejecutan los checks sin credenciales de despliegue. Después de integrar a `main`, GitHub Actions vuelve a verificar y publica mediante CDK con credenciales temporales OIDC. Hay un único ambiente, en la cuenta AWS `387483252302`, región `us-east-1`; las actualizaciones afectan la URL pública.

El frontend se sirve por HTTPS desde CloudFront, con un origen S3 privado y OAC. La metadata del build permite contrastar la revisión publicada con el commit y el run de Actions, sin mostrarla en la pantalla del juego. La preparación inicial y la operación se documentan en [acceso y entrega](docs/architecture/acceso-y-entrega.md).

## Documentación del producto

La especificación vigente se organiza por responsabilidad. Incluye las decisiones confirmadas y distingue las preferencias, los defaults propuestos y lo que sigue por resolver.

| Documento                                                | Qué define                                                                                                       |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [Experiencia y alcance](docs/intent/experiencia.md)      | Propósito, participación, interfaz y alcance de la primera versión.                                              |
| [Reglas del juego](docs/intent/juego.md)                 | Recorrido, reloj, acciones, obstáculos, objetos, salida y niveles.                                               |
| [Contrato del agente](docs/intent/agente.md)             | Información permitida, herramientas, instrucciones y configuración.                                              |
| [Intentos y reproducción](docs/intent/intentos.md)       | Ejecución, registro, persistencia y animación fiel.                                                              |
| [Consumo y puntuación](docs/intent/consumo-y-puntaje.md) | Tokens reales, costo, fórmula de puntos y comparación de resultados.                                             |
| [Monitoreo administrativo](docs/intent/monitoreo.md)     | Inventario confirmado, intentos usados, puntaje máximo, ventanas móviles, datos ausentes y actualización manual. |
| [Plataforma y operación](docs/intent/plataforma.md)      | Cuentas, cuota, capacidad, tecnologías, AWS y entrega automática.                                                |

Cada documento describe el comportamiento vigente y señala por separado las capacidades de fases posteriores. Los detalles técnicos pendientes no son decisiones aprobadas por aparecer enumerados.

## Referencias técnicas

Las consultas de servicios se conservan por tema, con fecha, fuentes y límites de evidencia. Describen capacidades disponibles; no reemplazan la especificación ni aprueban una arquitectura.

| Referencia                                           | Contenido                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [AgentCore](docs/reference/agentcore.md)             | Runtime con Strands, controles de memoria/contexto, TypeScript, tareas asíncronas y cuotas. |
| [Bedrock](docs/reference/bedrock.md)                 | Sonnet 5/4.6, APIs, selección de herramientas, tokens, caché y tarifas.                     |
| [Identidad y correo](docs/reference/identidad.md)    | Cognito, verificación de email, OTP, SES, interfaces y costos.                              |
| [Datos y entrega](docs/reference/datos-y-entrega.md) | DynamoDB, S3, Lambda/API Gateway, CDK, publicación web y GitHub Actions.                    |
| [Analítica de audiencia](docs/reference/analitica.md) | Propiedad GA4 de producción, cobertura y consultas para el dashboard. |
| [Cuenta AWS](docs/reference/cuenta-aws.md)           | Resultados de consultas de lectura al entorno y lo que esas consultas no verifican.         |

## Arquitectura

**Decisión final de ejecución:** AgentCore Runtime con Strands TypeScript y el proveedor nativo de Amazon Bedrock, mediante Converse sin streaming. Sonnet 4.6 es el único perfil operativo. No se usa Mantle. El registro conserva snapshots y resoluciones, y React/SVG compone la animación a partir de esos datos. El flujo publicado es Probar → cálculo con controles bloqueados → animación opcional a velocidad fija, hacia adelante y sin controles → resultado. El historial propio compara victorias cargadas. Las configuraciones guardadas del robot no contienen nivel y pueden seguir usándose cuando se agreguen recorridos en otro trabajo.

Están aprobados el contrato de registro, el reproductor, DynamoDB on-demand con S3 privado para cuerpos de inferencia, un único ambiente, la política diaria de cuota y Cognito Essentials con Managed Login. El User Pool está configurado para enviar confirmaciones, reenvíos y recuperación mediante SES en el mismo pool, con el remitente y la plantilla en español descritos arriba. El frontend React estático está publicado en S3 privado mediante CloudFront con Origin Access Control, usando CDK y GitHub Actions.

| Documento                                                           | Contenido                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [Ejecución del juego y agente](docs/architecture/ejecucion.md)      | Decisión Runtime/Strands/Bedrock, flujo de pantalla, continuidad, concurrencia y fallos.                      |
| [Persistencia y cuota](docs/architecture/datos.md)                  | DynamoDB/S3, registro completo, historial y política diaria aprobados.                                        |
| [Registro de ejecución](docs/architecture/registro-de-ejecucion.md) | Snapshots, acciones y resultados, fases, cierre y datos necesarios para reproducir.                           |
| [Animación](docs/architecture/animacion.md)                         | Sprites por capas, clips y reacciones, reproducción continua a velocidad fija y extensión del perfil vigente. |
| [Acceso y entrega](docs/architecture/acceso-y-entrega.md)           | Cognito con correo nativo por SES, publicación en S3 privado con CloudFront, un ambiente y CI/CD automático.  |

## Cómo mantener esta documentación

Actualizar el documento que corresponde cuando se acuerda un cambio de comportamiento o una restricción. Enlazar otras áreas cuando haga falta, sin mantener copias completas de la misma regla. Al implementar, documentar allí los detalles configurables elegidos y el fundamento de las limitaciones importantes; agregar las instrucciones de ejecución y operación cuando existan comandos y recursos reales.

Los documentos de `.work/` organizan objetivo, investigación y diseño vigentes. Referencian esta especificación y no son el único lugar donde se documentan decisiones. Conservar únicamente decisiones finales, puntos realmente pendientes y fundamentos técnicos útiles; no guardar cronologías de propuestas, conversaciones o revisiones.
