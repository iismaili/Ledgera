import { ApiProperty } from '@nestjs/swagger';

export class LivenessResponseDto {
  @ApiProperty({ example: 'ok', enum: ['ok'] })
  status!: 'ok';

  @ApiProperty({ example: 'ledgera-api' })
  service!: string;

  @ApiProperty({ example: '0.1.0' })
  version!: string;

  @ApiProperty({ example: '2026-12-14T12:00:00.000Z' })
  timestamp!: string;

  @ApiProperty({ example: '11111111-1111-4111-8111-111111111111' })
  correlationId!: string;
}

export class ReadinessChecksDto {
  @ApiProperty({ enum: ['up', 'down', 'skipped'], example: 'up' })
  database!: 'up' | 'down' | 'skipped';

  @ApiProperty({ enum: ['up', 'down', 'skipped'], example: 'up' })
  redis!: 'up' | 'down' | 'skipped';

  @ApiProperty({ enum: ['up', 'down', 'skipped'], example: 'up' })
  queue!: 'up' | 'down' | 'skipped';
}

export class ReadinessResponseDto {
  @ApiProperty({ enum: ['ready', 'degraded'], example: 'ready' })
  status!: 'ready' | 'degraded';

  @ApiProperty({ example: 'ledgera-api' })
  service!: string;

  @ApiProperty({ example: '0.1.0' })
  version!: string;

  @ApiProperty({ type: ReadinessChecksDto })
  checks!: ReadinessChecksDto;

  @ApiProperty({ example: '2026-12-14T12:00:00.000Z' })
  timestamp!: string;

  @ApiProperty({ example: '11111111-1111-4111-8111-111111111111' })
  correlationId!: string;
}

export class ApiErrorDetailDto {
  @ApiProperty({ required: false, example: 'limit' })
  field?: string;

  @ApiProperty({ example: 'limit en fazla 100 olabilir.' })
  reason!: string;
}

export class ApiErrorBodyDto {
  @ApiProperty({ example: 'VALIDATION_ERROR' })
  code!: string;

  @ApiProperty({ example: 'İstek doğrulaması başarısız oldu.' })
  message!: string;

  @ApiProperty({ type: [ApiErrorDetailDto] })
  details!: ApiErrorDetailDto[];
}

export class ApiErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ type: ApiErrorBodyDto })
  error!: ApiErrorBodyDto;

  @ApiProperty({ example: '11111111-1111-4111-8111-111111111111' })
  correlationId!: string;

  @ApiProperty({ example: '2026-12-14T12:00:00.000Z' })
  timestamp!: string;

  @ApiProperty({ example: '/api/v1/health/live' })
  path!: string;
}
