# Analítica de audiencia de Robot Runner

| Configuración de producción | Valor |
| --- | --- |
| Origen canónico | `https://robotrunner.guilleojeda.com` |
| Cuenta Analytics | `gojeda` · `239276884` |
| Propiedad GA4 | `Robot Runner` · `567703607` |
| Flujo web | `Robot Runner` · `16497143736` |
| ID de medición público | `G-M21388WDVP` |
| Zona de informes | Argentina, Córdoba (UTC−03:00) |
| Moneda | USD |
| Retención de datos de eventos | 14 meses. Este plazo se aplica a los datos de eventos utilizados en exploraciones. La mayoría de los informes agregados estándar tienen un historial independiente. |
| Idioma del contenido | Dimensión de evento `content_language`. En la Data API se llama `customEvent:content_language`. El campo `language` de GA informa el idioma del navegador. |
| Referencia excluida | Coincidencia exacta de `prompt-runner-game.auth.us-east-1.amazoncognito.com` |

La web usa la etiqueta de Google únicamente en las páginas públicas del juego. La medición mejorada, la detección automática de formularios/enlaces/historial, los datos proporcionados por usuarios, Google Signals y la personalización de anuncios están desactivados para esta integración. El monitor administrativo tiene su propio origen y autenticación. La API de monitoreo sigue siendo la fuente de los totales de cuentas y las métricas de producto.

## Consulta desde el dashboard

Reutilizar la autorización de solo lectura de Analytics del dashboard con acceso a esta propiedad. Enviar `POST https://analyticsdata.googleapis.com/v1beta/properties/567703607:runReport`. El identificador del flujo y el ID de medición sirven para la configuración de la etiqueta. Las consultas usan el ID numérico de la propiedad.

Por ejemplo, para consultar sesiones por adquisición y página de entrada:

```json
{
  "dateRanges": [{"startDate":"7daysAgo","endDate":"today"}],
  "dimensions": [
    {"name":"sessionSourceMedium"},
    {"name":"sessionCampaignName"},
    {"name":"landingPage"}
  ],
  "metrics": [{"name":"sessions"}]
}
```

Para inspeccionar vistas por página e idioma de contenido, usar `pagePath`, `customEvent:content_language` y `screenPageViews`. Para el tráfico saliente, filtrar `eventName = click` y consultar `linkDomain`, `linkUrl` y `eventCount`. El enlace de pie de página envía `outbound=true`. Para verificar acceso con la credencial real del dashboard, ejecutar la consulta anterior y comprobar que Google acepta la propiedad y devuelve los encabezados pedidos. Una respuesta sin filas no demuestra que se haya procesado el tráfico de prueba. Buscar la campaña `ga4_setup` y la fuente/medio `audience_dashboard_test / referral` en el intervalo que incluya la visita de aceptación.

[Referencia de dimensiones y métricas](https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema) · [Método runReport](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport)
