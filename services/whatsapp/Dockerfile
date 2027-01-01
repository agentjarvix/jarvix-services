# The WhatsApp gateway with the settings of Jarvix. Its code lives in digows/whatsapp-gateway: nothing here changes it.
FROM ghcr.io/digows/whatsapp-gateway:4.7.0@sha256:8d1d4b28326944bdd67e8207bc12c36050df3b555325dbcb0c36f22f5d0ab60d
LABEL org.opencontainers.image.title="Jarvix WhatsApp" \
      org.opencontainers.image.source="https://github.com/agentjarvix/jarvix-services" \
      org.opencontainers.image.version="4.7.0" \
      org.opencontainers.image.base.name="ghcr.io/digows/whatsapp-gateway:4.7.0@sha256:8d1d4b28326944bdd67e8207bc12c36050df3b555325dbcb0c36f22f5d0ab60d" \
      com.agentjarvix.whatsapp-gateway.contracts="4.7.0"
COPY gateway.json /opt/gateway/config/gateway.json
ENV GATEWAY_CONFIG=/opt/gateway/config/gateway.json
