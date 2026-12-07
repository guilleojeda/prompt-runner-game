# Plataforma y operación

Especificación acordada del producto. El código disponible implementa acceso Cognito, editor y API Lambda, ejecución periódica del nivel principal con llave y puerta mediante Runtime/Strands/Bedrock, intentos en DynamoDB y cuerpos privados en S3, configuraciones de robot guardadas, comparación de victorias propias cargadas y publicación mediante CDK y GitHub Actions. La URL pública está en [README](../../README.md). [Índice de documentación](../../README.md).

## Tecnologías y restricciones confirmadas

| Área | Decisión o preferencia |
|---|---|
| Frontend | React, con interfaz web responsive para computadora y celular. |
| Backend web | TypeScript en AWS Lambda. |
| Ejecución del agente | AgentCore Runtime con Strands en TypeScript. El ejecutor reúne coordinación del intento, motor y registro. |
| Infraestructura como código | AWS CDK en TypeScript. |
| Inferencia | Amazon Bedrock mediante el proveedor nativo `BedrockModel` de Strands y Converse sin streaming. Sonnet 4.6 es el único perfil operativo para intentos nuevos. Sonnet 5, GPT-5.6 Sol y Opus 5/5.5 se implementarán en fase 12, después de SES; GPT-6 Luna/Sol siguen diferidos. No se usa Mantle ni APIs directas. |
| Almacenamiento | DynamoDB en modo on-demand para datos estructurados y S3 privado para conservar completos los requests y responses de inferencia. |
| Identidad y correo | Amazon Cognito User Pool con Managed Login Essentials en español, email y contraseña, confirmación por código y recuperación administrada. Cognito envía por SES desde `hello@dondeaprendoaws.com`, con `EmailSendingAccount=DEVELOPER` y una plantilla HTML en español. |
| Hosting | React estático en un bucket S3 privado, servido por CloudFront con Origin Access Control (OAC). El build y la publicación se integran con CDK en TypeScript y GitHub Actions. La web usa `robotrunner.guilleojeda.com` con portada en `/`, juego en `/jugar` y privacidad en `/privacidad`. La zona del subdominio reside en la cuenta del juego, delegada desde la cuenta DNS del dominio padre. Identidad y API conservan sus endpoints AWS. |
| Ambiente inicial | Un único ambiente; sus actualizaciones afectan al público. |
| Cuenta y región | Cuenta `387483252302`, aplicación en `us-east-1`. La inferencia puede usar otras regiones si simplifica la solución. |
| Entrega | GitHub Actions para CI; CI/CD con despliegue automático. Repositorio: [guilleojeda/prompt-runner-game](https://github.com/guilleojeda/prompt-runner-game). |

Lambda aloja el backend web y AgentCore Runtime ejecuta el intento con Strands. La arquitectura preserva el [contrato del agente](agente.md), incluida la independencia entre decisiones y el control determinista de las acciones. Sus responsabilidades y fundamentos están en [ejecución](../architecture/ejecucion.md). El acceso al modelo y sus cuotas se resuelven en Bedrock; no justifican cambiar automáticamente de servicio o modelo.

Priorizar la solución más simple que funcione bien, con bajo costo de infraestructura, inferencia y mantenimiento. Las buenas prácticas deben proteger el comportamiento y la entrega de esta aplicación; no justifican añadir componentes, capas o mecanismos sin una necesidad concreta. Las separaciones entre motor, observación, catálogo, inferencia, registro e interfaz son responsabilidades de software, no una exigencia de desplegar un servicio por responsabilidad o por habilidad.

## Usuarios, acceso y cuota

Robot Runner: A puro prompt es una beta pública gratuita de Guille Ojeda, en español y con interfaz web adaptable a computadora y celular. Se prevé ampliar idiomas en el futuro, sin una fecha comprometida. La portada explica el objetivo, los tres pasos de juego y el desafío de configurar un agente real de IA; incluye capturas del editor y del recorrido. El contacto es `contacto@guilleojeda.com`.

La adaptación usa la misma interfaz y estado al cambiar de ancho. Las comprobaciones en navegador con tamaños de celular no equivalen a una prueba en dispositivo físico: siguen pendientes el teclado virtual, el tacto, la rotación y el retorno real de Cognito desde un teléfono. No se garantiza compatibilidad universal con todos los dispositivos o navegadores.

El registro está abierto a cualquier persona con un email que pueda verificar. Se usa un User Pool de Amazon Cognito, Managed Login Essentials en español, email y contraseña, confirmación por código y recuperación administrada. Cognito envía las confirmaciones, los reenvíos y la recuperación mediante SES desde `hello@dondeaprendoaws.com`; el asunto es **Tu código de verificación para el juego** y el cuerpo indica cómo usar el código en la pantalla donde se solicitó para confirmar el email o restablecer la contraseña. La cuenta se habilita después de demostrar acceso a la casilla. Si el envío falla o se limita, la interfaz informa el impedimento; un alta puede conservar el estado `UNCONFIRMED` y permitir un reenvío posterior. Nunca se aprueba el email automáticamente. Una pantalla mínima de la aplicación permite retomar la confirmación por email y código, incluso si se abandonó Managed Login. Confirmar no abre una sesión: luego se ingresa por Managed Login y se valida la identidad. Un fallo de envío no desconfirma usuarios ya verificados. La disponibilidad de correo depende del estado y las cuotas efectivos de SES, que se registran por separado del comportamiento de la aplicación.

Cada usuario dispone inicialmente de **100 intentos por día**, con un límite configurable. La cuota se contabiliza al admitir y persistir el intento en el servidor. El día de cuota usa `America/Argentina/Buenos_Aires` y se reinicia a medianoche de Argentina; la fecha la determina el servidor, no el cliente. Rechazos previos a la admisión, solicitudes duplicadas y reproducciones de registros existentes no consumen cuota. Una cancelación o un error posterior a la admisión conserva el consumo del intento y no tiene reintegro automático.

Una reproducción de un registro existente no crea un nuevo intento ni vuelve a consumir inferencia. La cuota se mantiene aunque se hagan solicitudes desde varias pestañas o sesiones de la misma cuenta. La admisión debe ser idempotente para que un reenvío de la misma solicitud duplicada no consuma otra unidad.

El jugador accede a sus propias configuraciones, objetos, intentos, resultados y registros. El servidor mantiene esa separación incluso si un cliente intenta consultar o modificar identificadores de otra cuenta. La existencia de cuentas no agrega un ranking público, roles administrativos ni un panel de administración como requisitos.

## Información conservada

La política pública describe el email de la cuenta, las configuraciones y el historial privado, incluido el registro de decisiones e inferencias. Las instrucciones, las descripciones de herramientas y la observación local se envían a Amazon Bedrock. El jugador puede solicitar la eliminación de su cuenta y esos datos escribiendo a `contacto@guilleojeda.com` desde el email registrado; la solicitud se verifica y se procesa manualmente. Los registros técnicos de operación se conservan aparte para diagnóstico y seguridad con acceso restringido.

La información del contrato vigente se conserva en el servidor, incluida la configuración del robot, el nivel asociado a cada intento, los eventos, observaciones, llamadas, resultados y métricas. Los intentos vigentes no caducan automáticamente mientras ese contrato siga operativo. Los datos de prueba de contratos anteriores pueden borrarse o quedar sin uso si no interfieren; no se exige migrarlos ni conservar lectores antiguos.

Se conserva también la preferencia de Animación y su valor fijado al pulsar Probar para cada intento. Desactivarla solo omite la reproducción automática: el servidor calcula y guarda el mismo registro completo. El flujo de bloqueo, animación opcional y resultado se define en [experiencia](experiencia.md).

## Analítica pública

La portada, el juego y la política pública del origen canónico `https://robotrunner.guilleojeda.com` usan el tag normal de Google Analytics 4. La [configuración pública de analítica](../reference/analitica.md) conserva los IDs, la zona, la moneda, la retención y la consulta de referencia. La recolección se limita a las tres rutas reales `/`, `/jugar` y `/privacidad`: cada documento envía una única vista explícita, y la navegación de superficies internas del editor no crea vistas virtuales.

La medición conserva sólo la información de adquisición anónima disponible (referente seguro y valores UTM permitidos) y el idioma visible como `content_language` (`es`, `en` o `unknown`). El pie de página mide el clic hacia `https://guilleojeda.com/` como evento GA4 `click` con `outbound=true`, `link_url`, `link_domain` y campaña segura. No se envían `user_id`, email, subject de Cognito, tokens, códigos de callback, prompts, instrucciones, contenido de formularios, identificadores de cuentas o intentos.

La configuración desactiva vistas automáticas, Google Signals, personalización y publicidad; usa cookies de medición con prefijo `rr` y ámbito del host de producción. El tag no se carga en localhost, previsualizaciones, rutas inesperadas, el monitor privado ni Cognito. Antes de cargarlo se limpia la URL visible para retirar callbacks y valores de campaña inseguros; el juego espera a que Cognito consuma un callback para no alterar su estado OIDC ni su almacenamiento. El bloqueo o fallo de la medición no bloquea acceso, navegación ni juego. La definición de `sign_up` verificado y su puente de atribución pertenecen a una fase de identidad separada y no se implementan en este slice.

Los datos del contrato vigente no caducan automáticamente mientras ese contrato siga operativo. La persistencia del producto no se reduce a la memoria del navegador o a la vida de una ejecución del agente. Los registros de contratos reemplazados no requieren lectores ni conservación; los datos de prueba pueden quedar sin uso o eliminarse.

El cálculo continúa al cerrar o recargar la página mediante la tarea de background de Runtime. Al volver, la interfaz recupera el intento y el valor de Animación fijado al pulsar Probar. Una caída del ejecutor conserva lo ya registrado y se informa como error; no hay reanudación automática del juego tras una falla de infraestructura. Los límites y la coordinación están en [ejecución](../architecture/ejecucion.md).

## Operación

La cuota por usuario sí es obligatoria y el bajo costo es una prioridad de las elecciones técnicas. Los costos de inferencia deben basarse en consumos reales y tarifas verificadas cuando se muestren; no se promete un costo mensual sin conocer el uso. Véase [consumo y puntuación](consumo-y-puntaje.md).

El tiempo de cálculo no es una restricción de experiencia fijada por el usuario. Los límites técnicos de los servicios siguen siendo hechos que la solución debe respetar para terminar o informar una ejecución correctamente; no se convierten en un nuevo objetivo de latencia.

## Configuración, seguridad y entrega

Las credenciales y secretos permanecen fuera del frontend y de los archivos públicos. La publicación usa credenciales temporales mediante OIDC. La preparación de servicios de fases posteriores puede requerir acceso temporal de operador; la verificación del hosting no acredita cuotas ni acceso a modelos.

Las descripciones e instrucciones del público solo influyen en la selección de acciones del catálogo del juego. No otorgan acceso a secretos, herramientas externas ni ejecución de código generado. Los esquemas y efectos reales pertenecen a la implementación; el servidor valida las solicitudes antes de ejecutarlas.

La configuración del modelo, parámetros de inferencia, límites de turnos, cuota diaria, pesos, valores de objetos y niveles debe estar documentada. Cuando se muestre dinero, también las tarifas y su fecha. Un cambio en las habilidades o instrucciones del jugador no requiere un despliegue ni crear nuevos recursos de agente.

La entrega usa pull requests con checks y despliegue automático desde `main` mediante GitHub Actions, OIDC y CDK en TypeScript. El ambiente es único y sus actualizaciones afectan al público. [README](../../README.md#desarrollo-local) describe la instalación y los comandos; [acceso y entrega](../architecture/acceso-y-entrega.md) conserva la preparación y operación. La entrada actual puede desarrollarse y verificarse sin credenciales ni inferencia. Las pruebas locales del agente usan transportes controlados; la aceptación operativa requiere invocaciones reales de Bedrock.

## Implementación y verificaciones

Las capacidades publicadas y sus límites se conservan en referencias técnicas. Estas fuentes permiten comparar soluciones; no convierten una alternativa en decisión aprobada.

| Tema | Base factual | Comportamiento y límites |
|---|---|---|
| Runtime + Strands | [AgentCore](../reference/agentcore.md) | Decisiones con contexto independiente, herramienta validada y registro durable implementados según [ejecución](../architecture/ejecucion.md). |
| Bedrock | [APIs, métricas y tarifas](../reference/bedrock.md) | Verificar acceso, cuotas e inferencia nativa de Sonnet 4.6. Los modelos de fase 12 requieren su propia verificación. Parámetros y ruta están definidos en [ejecución](../architecture/ejecucion.md#inferencia). |
| Acceso por email | [Identidad y correo](../reference/identidad.md) | Cognito Managed Login Essentials con confirmación y recuperación por código entregado mediante SES nativo sobre el mismo pool. |
| Cálculo independiente del navegador | [Tareas y sesiones](../reference/agentcore.md#continuidad-sesión-y-almacenamiento) | El cálculo continúa en el servidor al cerrar la pestaña; una nueva sesión recupera el estado y el resultado. Un proceso perdido no se reanuda automáticamente. |
| DynamoDB y registros | [Contrato de registro](../architecture/registro-de-ejecucion.md) y [datos](../architecture/datos.md) | Borradores e intentos del contrato vigente en DynamoDB on-demand; cuerpos de inferencia en S3 privado. Los formatos anteriores no se leen ni convierten. |
| Despliegue | [CDK y GitHub Actions](../reference/datos-y-entrega.md) | Hosting y workflow operativos mediante OIDC; [URL pública](../../README.md) y preparación AWS documentadas. El ambiente inicial es único. |

El estado observado mediante lecturas de la cuenta se documenta por separado en [cuenta AWS](../reference/cuenta-aws.md). Una consulta de cuota o disponibilidad no prueba la capacidad de la aplicación ni una inferencia exitosa.

Los mapas, los pesos y la calibración educativa se ajustan en el momento acordado en [experiencia](experiencia.md). Las comprobaciones de integración no reabren por sí solas las decisiones finales.

## Verificación de la plataforma

Al implementar, comprobar registro con email verificado, acceso a datos propios, recuperación entre sesiones y aplicación del límite diario ante solicitudes concurrentes. Verificar que ni el contexto del agente ni los recursos públicos contienen secretos o datos de otras cuentas. Probar continuidad al cerrar la página y recuperación con el valor de Animación fijado para el intento.

La entrega debe demostrar que el resultado desplegado corresponde a cambios verificados por el circuito configurado y que el flujo real puede usar Bedrock, persistir un intento y recuperarlo. No se inventa un objetivo de latencia o disponibilidad.
