# Theme Studio: web service + epkg in one container.
# The base is your local UniconOS epkg SDK image; start.sh / start.cmd finds it and passes it on.
# On plain Ubuntu the studio works too, but it cannot build packages.
ARG EPKG_IMAGE=ubuntu:22.04
FROM --platform=linux/amd64 ${EPKG_IMAGE}

ARG EPKG_IMAGE
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*

COPY app /opt/uniconos-theme-studio
ENV STUDIO_HOST=0.0.0.0 \
    STUDIO_PORT=8484 \
    STUDIO_DATA=/data \
    EPKG_MODE=local \
    EPKG_IMAGE=${EPKG_IMAGE} \
    PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8484
WORKDIR /opt/uniconos-theme-studio
ENTRYPOINT []
CMD ["python3", "server.py"]
