# First build the repository's Dockerfile as cpersona-upstream:local.
FROM cpersona-upstream:local
USER root
RUN pip install --no-cache-dir --no-deps tokenizers==0.22.2
ADD --checksum=sha256:21106b6d7dab2952c1d496fb21d5dc9db75c28ed361a05f5020bbba27810dd08 --chmod=0444 https://huggingface.co/BAAI/bge-m3/resolve/5617a9f61b028005a4858fdac845db406aefb181/tokenizer.json /opt/cloudflare/tokenizer.json
RUN chmod 0755 /opt/cloudflare
USER cpersona
COPY operating-context.toml /opt/cloudflare/operating-context.toml
COPY runtime.py /opt/cloudflare/runtime.py
ENV CPERSONA_EXPORT_DIR=/data/files \
    CPERSONA_OPERATING_CONTEXT_PATH=/opt/cloudflare/operating-context.toml \
    TOKENIZERS_PARALLELISM=false \
    OPENBLAS_NUM_THREADS=1
CMD ["python", "/opt/cloudflare/runtime.py"]
