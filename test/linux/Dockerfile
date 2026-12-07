FROM debian:stable-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends cups cups-client cups-bsd cups-filters ghostscript chromium curl ca-certificates socat \
 && rm -rf /var/lib/apt/lists/*
RUN sed -i 's/^#*\s*FileDevice.*/FileDevice Yes/' /etc/cups/cups-files.conf && (grep -q '^FileDevice Yes' /etc/cups/cups-files.conf || echo 'FileDevice Yes' >> /etc/cups/cups-files.conf)
