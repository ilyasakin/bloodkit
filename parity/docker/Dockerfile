FROM debian:bookworm-slim
RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
       bash coreutils grep sed gawk jq findutils python3 \
    && rm -rf /var/lib/apt/lists/*
COPY oracle.py /usr/local/bin/bloodkit-oracle
RUN chmod +x /usr/local/bin/bloodkit-oracle
ENTRYPOINT ["python3", "/usr/local/bin/bloodkit-oracle"]
