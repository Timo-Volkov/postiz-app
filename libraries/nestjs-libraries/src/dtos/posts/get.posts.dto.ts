import {
  IsOptional,
  IsString,
  IsDateString,
  IsIn,
} from 'class-validator';

export class GetPostsDto {
  @IsDateString()
  startDate: string;

  @IsDateString()
  endDate: string;

  @IsOptional()
  @IsString()
  customer: string;

  @IsOptional()
  @IsString()
  campaignId?: string;

  @IsOptional()
  @IsIn(['createdAt', 'publishDate'])
  dateField?: 'createdAt' | 'publishDate';

  @IsOptional()
  @IsIn(['analytics'])
  view?: 'analytics';
}
