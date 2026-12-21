export function readerConfig(env=process.env){
  return {host:env.SF_PG_HOST||'db',port:Number(env.SF_PG_PORT||5432),
    database:env.SF_PG_DATABASE||'sublab',user:'risk_reader',password:env.READER_PW,
    connectionTimeoutMillis:4000,statement_timeout:5000}
}
